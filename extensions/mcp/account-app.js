export const ACCOUNT_APP_URI = 'ui://gemini-app/account.html';
export const ACCOUNT_APP_MIME_TYPE = 'text/html;profile=mcp-app';

export const ACCOUNT_APP_RESOURCE = Object.freeze({
  uri: ACCOUNT_APP_URI,
  name: 'Gemini App Account & Quota',
  description: 'Interactive OAuth sign-in, subscription tier, and live quota panel for mcp-gemini-app.',
  mimeType: ACCOUNT_APP_MIME_TYPE,
  _meta: {
    ui: {
      prefersBorder: false,
    },
  },
});


import {
  ACCOUNT_APP_LOCALES,
  resolveAccountAppLocale,
  ACCOUNT_APP_I18N,
  SERIALIZED_I18N,
} from './account-app-i18n.js';
import { ACCOUNT_APP_CSS, AVATAR_DATA_URI } from './account-app-styles.js';

export {
  ACCOUNT_APP_LOCALES,
  resolveAccountAppLocale,
  ACCOUNT_APP_I18N,
};

const ACCOUNT_APP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Gemini App</title>
<style>
${ACCOUNT_APP_CSS}
</style>
</head>
<body>
<div id="root" class="wrap"></div>
<script>
(() => {
  const PROTOCOL_VERSION = '2026-01-26';
  const I18N = ${SERIALIZED_I18N};
  const LANG_OPTIONS = [
    ['en', 'EN', 'English'],
    ['zh-HK', '繁', '繁體中文'],
    ['zh-CN', '简', '简体中文'],
  ];
  const FEATURE_I18N_KEYS = {
    image: ['featureImageLabel', 'featureImageDesc'],
    music: ['featureMusicLabel', 'featureMusicDesc'],
    video: ['featureVideoLabel', 'featureVideoDesc'],
    search: ['featureSearchLabel', 'featureSearchDesc'],
    youtube: ['featureYoutubeLabel', 'featureYoutubeDesc'],
  };
  let hostLocale = 'en';
  let manualLocale = null;

  function resolveLocale(rawLocale) {
    if (typeof rawLocale !== 'string') return 'en';
    const cleaned = rawLocale.trim().split(/[.@]/)[0].trim().toLowerCase();
    if (!cleaned) return 'en';
    const parts = cleaned.split(/[-_]+/).filter(Boolean);
    if (parts[0] !== 'zh') return 'en';
    if (parts.length === 1) return 'zh-CN';
    if (parts.includes('hant')) return 'zh-HK';
    if (parts.includes('hans')) return 'zh-CN';
    if (parts.slice(1).some((p) => /^[a-z]{4}$/.test(p))) return 'en';
    if (parts.includes('hk') || parts.includes('tw') || parts.includes('mo')) return 'zh-HK';
    if (parts.includes('cn') || parts.includes('sg')) return 'zh-CN';
    return 'en';
  }

  function currentLocale() {
    return manualLocale || hostLocale;
  }

  function syncDocumentLang() {
    document.documentElement.lang = currentLocale();
  }

  function t(key, params) {
    const entry = I18N[key];
    let str = entry ? (entry[currentLocale()] || entry.en || key) : key;
    if (params && typeof params === 'object') {
      str = str.replace(/\\{([A-Za-z0-9_]+)\\}/g, (match, name) => (
        Object.prototype.hasOwnProperty.call(params, name) && params[name] !== undefined && params[name] !== null
          ? String(params[name])
          : match
      ));
    }
    return str;
  }

  function resolveBannerText(banner) {
    if (!banner) return '';
    if (banner.key) {
      const params = banner.params && typeof banner.params === 'object' ? { ...banner.params } : undefined;
      if (params && banner.detailFallbackKey && !params.detail) {
        params.detail = t(banner.detailFallbackKey);
      }
      return t(banner.key, params);
    }
    return String(banner.text || '');
  }

  function setManualLocale(nextLang) {
    if (nextLang !== 'en' && nextLang !== 'zh-HK' && nextLang !== 'zh-CN') return;
    manualLocale = nextLang;
    syncDocumentLang();
    render();
    const activeLangBtn = root.querySelector('[data-role="lang-toggle"][data-lang="' + nextLang + '"]');
    if (activeLangBtn && typeof activeLangBtn.focus === 'function') {
      try { activeLangBtn.focus(); } catch {}
    }
  }
  const AVATAR_DATA_URI = '${AVATAR_DATA_URI}';
  const RPC_TIMEOUT_MS = 15000;
  const ANTIGRAVITY_RPC_TIMEOUT_MS = 25000;
  const TERMS_RPC_TIMEOUT_MS = 35000;
  const CALLBACK_RPC_TIMEOUT_MS = 45000;
  const CONVERSATIONS_RPC_TIMEOUT_MS = 120000;
  const GOOGLE_HISTORY_ACTIVITY_URL = 'https://myactivity.google.com/product/gemini';
  const COPIED_LABEL_MS = 1800;
  const POLL_DELAY_MS = 1500;
  const AUTO_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
  const AUTO_REFRESH_RESUME_STALE_MS = 60 * 1000;
  const root = document.getElementById('root');

  const idPrefix = (() => {
    try {
      const buf = new Uint32Array(2);
      crypto.getRandomValues(buf);
      return buf[0].toString(36) + buf[1].toString(36) + '-';
    } catch {
      return Math.random().toString(36).slice(2, 10) + '-';
    }
  })();

  let nextId = 1;
  let snapshotSeq = 0;
  let lastServerSeq = 0;
  const pendingRpc = new Map();
  let trustedHostOrigin = null;
  let initialized = false;
  let disposed = false;
  let receivedInitialResult = false;
  let bootstrapTimer = null;
  let pollTimer = null;
  let pollInFlight = false;
  let autoRefreshTimer = null;
  let autoRefreshInFlight = false;
  let lastDirectQuotaSyncedAt = 0;
  let lastGatewayQuotaSyncedAt = 0;
  let copiedResetTimer = null;
  let agyCliCopiedTimer = null;
  let agyBridgeCopiedTimer = null;
  let resizeObserver = null;
  let activePendingFlowDomId = null;
  let activePendingFlowHasUrl = false;

  let state = {
    loading: true,
    busy: false,
    connectionMode: 'direct',
    gateway: {
      configured: false,
      url: null,
      hasApiKey: false,
      apiKeyMask: null,
      defaultModel: 'auto',
      autoResolvedModel: null,
      connected: false,
      models: [],
      mcpAvailable: null,
      mcpNote: null,
      quotaParsed: null,
      quotaUpdatedAt: null,
      error: null,
    },
    gatewayUrlInput: '',
    gatewayApiKeyInput: '',
    gatewayClearApiKey: false,
    gatewayDirty: false,
    directAccountPreserved: false,
    signedIn: false,
    readOnlyExternal: false,
    serverInstanceId: null,
    accountEpoch: 0,
    accountEmail: null,
    termsAccepted: false,
    termsVersion: null,
    subscriptionTier: 'unknown',
    tierLabel: 'Unknown',
    tierConfirmed: false,
    availableModels: [],
    eligibleModels: [],
    autoResolvedModel: null,
    quotaRows: [],
    quotaError: null,
    history: { checked: false, enabled: null, checkedAt: null },
    memory: { checked: false, enabled: null, checkedAt: null },
    conversations: { checked: false, count: null, truncated: false, checkedAt: null, lastClear: null },
    privacyCheckIncomplete: false,
    pendingLogin: null,
    features: null,
    acceptTerms: false,
    confirmTermsSnapshot: null,
    confirmHistorySnapshot: null,
    confirmClearConversationsSnapshot: null,
    callbackInput: '',
    manualCopyFlowId: null,
    copiedFlowId: null,
    confirmLogoutSnapshot: null,
    antigravityRouting: null,
    confirmAntigravityAction: null,
    antigravityPendingRestart: null, // null | 'enabled' | 'synced' | 'disabled'
    antigravityRestartDismissed: false,
    agyCliCopied: false,
    agyBridgeCopied: false,
    banner: null,
    openDetails: {
      pendingCallback: false,
      pendingCallbackFlowId: null,
      models: false,
      agyModels: false,
      agyCli: false,
      terms: false,
      clearConversations: false,
    },
  };

  let autoPrivacyCheckedKey = null;
  let autoAntigravityCheckedKey = null;

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') node.className = v;
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else if (k in node && k !== 'list' && k !== 'type') node[k] = v;
        else node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (const child of children) {
      if (child === undefined || child === null || child === false) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function isTrustedGoogleAuthUrl(raw) {
    if (typeof raw !== 'string' || !raw || raw.length > 4096) return false;
    try {
      const u = new URL(raw);
      return u.protocol === 'https:' && u.hostname === 'accounts.google.com' && u.pathname.startsWith('/o/oauth2/');
    } catch {
      return false;
    }
  }

  // Only the fixed Google Gemini Activity page may be opened from the history card.
  function isTrustedHistoryActivityUrl(raw) {
    return typeof raw === 'string' && raw === GOOGLE_HISTORY_ACTIVITY_URL;
  }

  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    if (ctx.theme === 'dark' || ctx.theme === 'light') {
      document.documentElement.setAttribute('data-theme', ctx.theme);
    }
    const vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === 'object') {
      for (const [key, value] of Object.entries(vars)) {
        if (typeof key === 'string' && key.startsWith('--') && typeof value === 'string') {
          document.documentElement.style.setProperty(key, value);
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(ctx, 'locale')) {
      const nextHostLocale = resolveLocale(ctx.locale);
      if (nextHostLocale !== hostLocale) {
        hostLocale = nextHostLocale;
        if (manualLocale === null) {
          syncDocumentLang();
          render();
        }
      }
    }
  }

  function postRpc(payload) {
    if (disposed) return;
    window.parent.postMessage(payload, trustedHostOrigin || '*');
  }

  function sendRequest(method, params, timeoutMs = RPC_TIMEOUT_MS) {
    if (disposed) return Promise.reject(new Error('View disposed'));
    const id = idPrefix + String(nextId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pendingRpc.has(id)) return;
        pendingRpc.delete(id);
        reject(new Error('Host request timed out'));
      }, timeoutMs);
      pendingRpc.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      postRpc({ jsonrpc: '2.0', id, method, params: params || {} });
    });
  }

  function sendNotification(method, params) {
    postRpc({ jsonrpc: '2.0', method, params: params || {} });
  }

  function reportSize() {
    if (!initialized || disposed) return;
    const rect = document.documentElement.getBoundingClientRect();
    const height = Math.ceil(Math.max(document.body.scrollHeight, rect.height));
    const width = Math.ceil(rect.width);
    if (height > 0) {
      sendNotification('ui/notifications/size-changed', { width, height });
    }
  }

  function clearCopiedResetTimer() {
    if (copiedResetTimer) {
      clearTimeout(copiedResetTimer);
      copiedResetTimer = null;
    }
  }

  function clearManualCopyState() {
    clearCopiedResetTimer();
    if (agyCliCopiedTimer) {
      clearTimeout(agyCliCopiedTimer);
      agyCliCopiedTimer = null;
    }
    if (agyBridgeCopiedTimer) {
      clearTimeout(agyBridgeCopiedTimer);
      agyBridgeCopiedTimer = null;
    }
    state.manualCopyFlowId = null;
    state.copiedFlowId = null;
  }

  function clearPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function clearAutoRefresh() {
    if (autoRefreshTimer) {
      clearTimeout(autoRefreshTimer);
      autoRefreshTimer = null;
    }
  }

  function quotaRowRank(row) {
    const label = typeof row?.label === 'string'
      ? row.label.normalize('NFKC').trim().toLowerCase().replace(/[\\s_-]+/g, ' ')
      : '';
    if (label === 'current usage') return 0;
    if (label === 'weekly limit') return 1;
    return 2;
  }

  function sortQuotaRows(rows) {
    if (!Array.isArray(rows) || rows.length <= 1) return Array.isArray(rows) ? rows.slice() : [];
    return rows
      .map((row, index) => ({ row, index, rank: quotaRowRank(row) }))
      .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
      .map((entry) => entry.row);
  }

  function isPendingOAuthFlow() {
    return Boolean(state.pendingLogin && (state.pendingLogin.state === 'pending' || state.pendingLogin.state === 'finalizing'));
  }

  function canAutoRefreshQuota() {
    if (disposed || !initialized || state.loading || state.busy) return false;
    if (pollInFlight || autoRefreshInFlight || isPendingOAuthFlow()) return false;
    if (typeof document.hidden === 'boolean' && document.hidden) return false;
    if (state.confirmAntigravityAction) return false;
    if (state.connectionMode === 'gateway') {
      if (!state.gateway || !state.gateway.configured || !state.gateway.connected || state.gatewayDirty) return false;
      return true;
    }
    if (!state.signedIn) return false;
    if (snapshotMatchesCurrent(state.confirmLogoutSnapshot) || snapshotMatchesCurrent(state.confirmTermsSnapshot) || snapshotMatchesCurrent(state.confirmHistorySnapshot)) return false;
    return true;
  }

  function getActiveQuotaSyncedAt() {
    return state.connectionMode === 'gateway' ? lastGatewayQuotaSyncedAt : lastDirectQuotaSyncedAt;
  }

  function setActiveQuotaSyncedAt(ts) {
    if (state.connectionMode === 'gateway') lastGatewayQuotaSyncedAt = ts;
    else lastDirectQuotaSyncedAt = ts;
  }

  async function triggerAutoRefreshQuota() {
    if (!canAutoRefreshQuota()) {
      scheduleAutoRefresh();
      return;
    }
    autoRefreshInFlight = true;
    setActiveQuotaSyncedAt(Date.now());
    try {
      await callTool('gemini_account_ui_action', { action: 'refresh_quota' }, { silent: true });
    } catch {
      // Background refresh failures stay silent; manual Refresh surfaces errors.
    } finally {
      autoRefreshInFlight = false;
      scheduleAutoRefresh();
    }
  }

  function scheduleAutoRefresh() {
    clearAutoRefresh();
    if (disposed || !initialized || isPendingOAuthFlow()) return;
    if (state.confirmAntigravityAction) return false;
    if (state.connectionMode === 'gateway') {
      if (!state.gateway || !state.gateway.configured || !state.gateway.connected) return;
    } else if (!state.signedIn) {
      return;
    }
    if (typeof document.hidden === 'boolean' && document.hidden) return;
    const syncedAt = getActiveQuotaSyncedAt();
    const elapsed = syncedAt > 0 ? Math.max(0, Date.now() - syncedAt) : 0;
    const delayMs = Math.max(1000, AUTO_REFRESH_INTERVAL_MS - elapsed);
    autoRefreshTimer = setTimeout(() => {
      autoRefreshTimer = null;
      triggerAutoRefreshQuota();
    }, delayMs);
  }

  function onViewResume() {
    if (typeof document.hidden === 'boolean' && document.hidden) return;
    if (!canAutoRefreshQuota()) return;
    const syncedAt = getActiveQuotaSyncedAt();
    if (syncedAt === 0 || Date.now() - syncedAt >= AUTO_REFRESH_RESUME_STALE_MS) {
      triggerAutoRefreshQuota();
    } else {
      scheduleAutoRefresh();
    }
  }

  function scheduleNextPoll() {
    clearPolling();
    if (disposed) return;
    const isPending = Boolean(state.pendingLogin && (state.pendingLogin.state === 'pending' || state.pendingLogin.state === 'finalizing'));
    if (!isPending) return;
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      if (disposed || pollInFlight || state.busy) {
        scheduleNextPoll();
    scheduleAutoRefresh();
        return;
      }
      pollInFlight = true;
      try {
        await callTool('gemini_account_ui_action', { action: 'poll' }, { silent: true });
      } catch {
        // Retry on next cycle while still pending.
      } finally {
        pollInFlight = false;
        scheduleNextPoll();
    scheduleAutoRefresh();
      }
    }, POLL_DELAY_MS);
  }

  function teardown() {
    if (disposed) return;
    disposed = true;
    clearPolling();
    clearAutoRefresh();
    clearCopiedResetTimer();
    if (agyCliCopiedTimer) {
      clearTimeout(agyCliCopiedTimer);
      agyCliCopiedTimer = null;
    }
    if (agyBridgeCopiedTimer) {
      clearTimeout(agyBridgeCopiedTimer);
      agyBridgeCopiedTimer = null;
    }
    if (typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onViewResume);
    }
    if (typeof window.removeEventListener === 'function') {
      window.removeEventListener('focus', onViewResume);
    }
    if (versionTimer) clearInterval(versionTimer);
    if (bootstrapTimer) {
      clearTimeout(bootstrapTimer);
      bootstrapTimer = null;
    }
    if (resizeObserver) {
      try { resizeObserver.disconnect(); } catch {}
      resizeObserver = null;
    }
    for (const waiter of pendingRpc.values()) {
      try { waiter.reject(new Error('View closed')); } catch {}
    }
    pendingRpc.clear();
  }

  function applyStructured(data, seq) {
    if (disposed || !data || typeof data !== 'object') return;
    const incomingServerId = typeof data.serverInstanceId === 'string' && data.serverInstanceId ? data.serverInstanceId : null;
    if (typeof data.stateSeq === 'number') {
      if (incomingServerId && state.serverInstanceId && incomingServerId !== state.serverInstanceId) {
        lastServerSeq = 0;
      }
      if (data.stateSeq < lastServerSeq) return;
      lastServerSeq = data.stateSeq;
    } else {
      if (seq !== undefined && seq < snapshotSeq) return;
      if (seq !== undefined) snapshotSeq = seq;
    }

    const prevFlowId = state.pendingLogin && state.pendingLogin.flowId;
    const prevFlowState = state.pendingLogin && state.pendingLogin.state;
    const prevEpoch = state.accountEpoch;
    const prevServerId = state.serverInstanceId;
    const prevMode = state.connectionMode;
    const prevGwUrl = state.gateway && state.gateway.url;
    const wasPending = prevFlowState === 'pending' || prevFlowState === 'finalizing';
    const wasSignedIn = state.signedIn;

    state.loading = false;
    if (data.connectionMode === 'direct' || data.connectionMode === 'gateway') {
      state.connectionMode = data.connectionMode;
    }
    if (data.gateway && typeof data.gateway === 'object') {
      state.gateway = {
        configured: Boolean(data.gateway.configured),
        url: typeof data.gateway.url === 'string' && data.gateway.url ? data.gateway.url : null,
        hasApiKey: Boolean(data.gateway.hasApiKey),
        apiKeyMask: typeof data.gateway.apiKeyMask === 'string' && data.gateway.apiKeyMask ? data.gateway.apiKeyMask : null,
        defaultModel: typeof data.gateway.defaultModel === 'string' && data.gateway.defaultModel ? data.gateway.defaultModel : 'auto',
        autoResolvedModel: typeof data.gateway.autoResolvedModel === 'string' && data.gateway.autoResolvedModel ? data.gateway.autoResolvedModel : null,
        connected: Boolean(data.gateway.connected),
        models: Array.isArray(data.gateway.models) ? data.gateway.models : [],
        mcpAvailable: typeof data.gateway.mcpAvailable === 'boolean' ? data.gateway.mcpAvailable : null,
        mcpNote: typeof data.gateway.mcpNote === 'string' && data.gateway.mcpNote ? data.gateway.mcpNote : null,
        quotaParsed: data.gateway.quotaParsed && typeof data.gateway.quotaParsed === 'object' ? data.gateway.quotaParsed : null,
        quotaUpdatedAt: typeof data.gateway.quotaUpdatedAt === 'string' && data.gateway.quotaUpdatedAt ? data.gateway.quotaUpdatedAt : null,
        error: typeof data.gateway.error === 'string' && data.gateway.error ? data.gateway.error : null,
      };
      if (!state.gatewayDirty || state.gateway.url !== prevGwUrl) {
        state.gatewayUrlInput = state.gateway.url || '';
        if (state.gateway.url !== prevGwUrl) {
          state.gatewayApiKeyInput = '';
          state.gatewayClearApiKey = false;
        }
        state.gatewayDirty = false;
      }
      if (state.gateway.connected && state.gateway.quotaUpdatedAt) {
        const syncedMs = Date.parse(state.gateway.quotaUpdatedAt);
        if (Number.isFinite(syncedMs)) lastGatewayQuotaSyncedAt = syncedMs;
      } else if (!state.gateway.configured || !state.gateway.connected) {
        lastGatewayQuotaSyncedAt = 0;
      }
    }
    if (typeof data.directAccountPreserved === 'boolean') {
      state.directAccountPreserved = data.directAccountPreserved;
    } else if (typeof data.signedIn === 'boolean') {
      state.directAccountPreserved = data.signedIn;
    }
    if (typeof data.signedIn === 'boolean') state.signedIn = data.signedIn;
    if (typeof data.readOnlyExternal === 'boolean') state.readOnlyExternal = data.readOnlyExternal;
    if (incomingServerId) state.serverInstanceId = incomingServerId;
    if (typeof data.accountEpoch === 'number') state.accountEpoch = data.accountEpoch;
    if ('accountEmail' in data) state.accountEmail = typeof data.accountEmail === 'string' && data.accountEmail ? data.accountEmail : null;
    if (typeof data.termsAccepted === 'boolean') state.termsAccepted = data.termsAccepted;
    if ('termsVersion' in data) state.termsVersion = typeof data.termsVersion === 'number' ? data.termsVersion : null;
    if (typeof data.subscriptionTier === 'string') state.subscriptionTier = data.subscriptionTier;
    if (typeof data.tierLabel === 'string') state.tierLabel = data.tierLabel;
    if (typeof data.tierConfirmed === 'boolean') state.tierConfirmed = data.tierConfirmed;
    if (Array.isArray(data.availableModels)) state.availableModels = data.availableModels;
    if (Array.isArray(data.eligibleModels)) state.eligibleModels = data.eligibleModels;
    if ('autoResolvedModel' in data) state.autoResolvedModel = typeof data.autoResolvedModel === 'string' && data.autoResolvedModel ? data.autoResolvedModel : null;

    const serverSwitched = Boolean(state.serverInstanceId && prevServerId && state.serverInstanceId !== prevServerId);
    const epochChanged = state.accountEpoch !== prevEpoch || serverSwitched;
    if (!state.signedIn || epochChanged) {
      state.quotaRows = [];
      state.quotaError = null;
      lastDirectQuotaSyncedAt = 0;
      state.confirmTermsSnapshot = null;
      state.confirmHistorySnapshot = null;
      state.confirmClearConversationsSnapshot = null;
      state.confirmLogoutSnapshot = null;
    }
    if (data.history && typeof data.history === 'object') {
      state.history = {
        checked: data.history.checked === true,
        enabled: typeof data.history.enabled === 'boolean' ? data.history.enabled : null,
        checkedAt: typeof data.history.checkedAt === 'string' && data.history.checkedAt ? data.history.checkedAt : null,
      };
    } else if (data.connectionMode === 'gateway' || !state.signedIn || epochChanged) {
      state.history = { checked: false, enabled: null, checkedAt: null };
    }
    if (data.memory && typeof data.memory === 'object') {
      state.memory = {
        checked: data.memory.checked === true,
        enabled: typeof data.memory.enabled === 'boolean' ? data.memory.enabled : null,
        checkedAt: typeof data.memory.checkedAt === 'string' && data.memory.checkedAt ? data.memory.checkedAt : null,
      };
    } else if (data.connectionMode === 'gateway' || !state.signedIn || epochChanged) {
      state.memory = { checked: false, enabled: null, checkedAt: null };
    }
    if (data.conversations && typeof data.conversations === 'object') {
      state.conversations = {
        checked: data.conversations.checked === true,
        count: typeof data.conversations.count === 'number' ? data.conversations.count : null,
        truncated: Boolean(data.conversations.truncated),
        checkedAt: typeof data.conversations.checkedAt === 'string' && data.conversations.checkedAt ? data.conversations.checkedAt : null,
        lastClear: data.conversations.lastClear && typeof data.conversations.lastClear === 'object' ? data.conversations.lastClear : null,
      };
    } else if (data.connectionMode === 'gateway' || !state.signedIn || epochChanged) {
      state.conversations = { checked: false, count: null, truncated: false, checkedAt: null, lastClear: null };
    }
    if (state.connectionMode === 'gateway' || !state.signedIn || epochChanged) {
      autoPrivacyCheckedKey = null;
      state.confirmHistorySnapshot = null;
      state.confirmClearConversationsSnapshot = null;
    }
    if (
      state.confirmHistorySnapshot &&
      state.history.checked &&
      state.history.enabled === state.confirmHistorySnapshot.enabled
    ) {
      state.confirmHistorySnapshot = null;
    }
    if (data.quotaIncluded === true) {
      state.quotaRows = Array.isArray(data.quotaRows) ? sortQuotaRows(data.quotaRows) : [];
      state.quotaError = data.quotaError || null;
      lastDirectQuotaSyncedAt = Date.now();
    } else if (data.quotaIncluded === undefined) {
      if (Array.isArray(data.quotaRows) && data.quotaRows.length > 0) {
        state.quotaRows = sortQuotaRows(data.quotaRows);
        lastDirectQuotaSyncedAt = Date.now();
      }
      if ('quotaError' in data && data.quotaError) state.quotaError = data.quotaError;
    }
    if ('pendingLogin' in data) state.pendingLogin = data.pendingLogin || null;
    if (data.features && typeof data.features === 'object') state.features = data.features;
    if (serverSwitched) {
      state.antigravityRouting = null;
      state.confirmAntigravityAction = null;
      state.antigravityPendingRestart = null;
      state.antigravityRestartDismissed = false;
      state.agyCliCopied = false;
      if (agyCliCopiedTimer) {
        clearTimeout(agyCliCopiedTimer);
        agyCliCopiedTimer = null;
      }
      state.agyBridgeCopied = false;
      if (agyBridgeCopiedTimer) {
        clearTimeout(agyBridgeCopiedTimer);
        agyBridgeCopiedTimer = null;
      }
      autoAntigravityCheckedKey = null;
    }
    if (data.antigravityRouting && typeof data.antigravityRouting === 'object') {
      state.antigravityRouting = data.antigravityRouting;
      if (data.antigravityRouting.restartRequired === false) {
        state.antigravityPendingRestart = null;
        state.antigravityRestartDismissed = false;
      } else if (data.antigravityRouting.restartRequired === true) {
        const nextKind = data.antigravityRouting.restartKind || (data.antigravityRouting.enabled ? 'enabled' : 'disabled');
        if (state.antigravityPendingRestart !== nextKind) {
          state.antigravityPendingRestart = nextKind;
          state.antigravityRestartDismissed = false;
        }
      }
    }
    if (state.confirmAntigravityAction && !antigravitySnapshotMatchesCurrent(state.confirmAntigravityAction)) {
      state.confirmAntigravityAction = null;
    }

    const nextFlowId = state.pendingLogin && state.pendingLogin.flowId;
    const nextPending = Boolean(state.pendingLogin && (state.pendingLogin.state === 'pending' || state.pendingLogin.state === 'finalizing'));
    const nextFlowHasUrl = Boolean(nextPending && isTrustedGoogleAuthUrl(state.pendingLogin.authorizationUrl || ''));

    const nextFlowState = state.pendingLogin && state.pendingLogin.state;
    if (!nextPending || nextFlowId !== prevFlowId) {
      state.callbackInput = '';
      state.acceptTerms = false;
      state.openDetails.pendingCallback = false;
      state.openDetails.pendingCallbackFlowId = null;
      clearManualCopyState();
    } else if (nextFlowState === 'finalizing') {
      clearManualCopyState();
    }
    if (!state.signedIn) {
      state.accountEmail = null;
      state.termsAccepted = false;
      state.termsVersion = null;
      state.confirmTermsSnapshot = null;
      state.confirmHistorySnapshot = null;
      state.confirmClearConversationsSnapshot = null;
      state.confirmLogoutSnapshot = null;
      if (state.connectionMode !== 'gateway') {
        state.openDetails.models = false;
      }
      state.openDetails.terms = false;
      state.openDetails.clearConversations = false;
    }
    if (state.termsAccepted) {
      state.confirmTermsSnapshot = null;
      state.openDetails.terms = false;
    }

    if (!state.signedIn || state.connectionMode === 'gateway' || epochChanged || (state.history.checked && state.memory.checked)) {
      state.privacyCheckIncomplete = false;
    }

    if (data.errorMessage) {
      state.banner = { kind: 'err', text: String(data.errorMessage) };
    } else if (data.notice) {
      state.banner = { kind: data.noticeKind || 'info', text: String(data.notice) };
    } else if (wasPending && !nextPending && state.signedIn) {
      state.banner = state.accountEmail
        ? { kind: 'ok', key: 'bannerSignedInAs', params: { email: state.accountEmail } }
        : { kind: 'ok', key: 'bannerSignedIn' };
    }

    const samePendingFlow =
      nextPending &&
      activePendingFlowDomId !== null &&
      activePendingFlowDomId === nextFlowId &&
      prevFlowState === (state.pendingLogin && state.pendingLogin.state) &&
      activePendingFlowHasUrl === nextFlowHasUrl;

    if (!samePendingFlow) {
      render();
    } else {
      updateBannerOnly();
    }

    scheduleNextPoll();
    scheduleAutoRefresh();

    const accountChanged = state.signedIn && (!wasSignedIn || epochChanged);
    if (wasPending && accountChanged && !state.quotaRows.length) {
      callTool('gemini_account_ui_action', { action: 'refresh_quota' }, { silent: true }).catch(() => {});
    }
    if (state.antigravityRouting === null) {
      const agyKey = state.serverInstanceId || 'default';
      if (autoAntigravityCheckedKey !== agyKey) {
        autoAntigravityCheckedKey = agyKey;
        callTool('gemini_account_ui_action', { action: 'refresh_antigravity_routing' }, { silent: true }).catch(() => {});
      }
    }
    if (
      state.connectionMode === 'direct' &&
      state.signedIn &&
      !nextPending &&
      (!state.history.checked || !state.memory.checked)
    ) {
      const checkKey = (state.serverInstanceId || '') + ':' + String(state.accountEpoch);
      if (autoPrivacyCheckedKey !== checkKey) {
        autoPrivacyCheckedKey = checkKey;
        callTool('gemini_account_ui_action', { action: 'check_privacy' }, { silent: true, timeoutMs: TERMS_RPC_TIMEOUT_MS })
          .then((res) => {
            if (disposed || state.connectionMode !== 'direct' || !state.signedIn) return;
            const incomplete = Boolean(res && res.isError) || !state.history.checked || !state.memory.checked;
            if (incomplete && !state.privacyCheckIncomplete) {
              state.privacyCheckIncomplete = true;
              render();
            }
          })
          .catch(() => {
            if (disposed || state.connectionMode !== 'direct' || !state.signedIn) return;
            if (!state.history.checked || !state.memory.checked) {
              state.privacyCheckIncomplete = true;
              render();
            }
          });
      }
    }
  }

  async function callTool(name, args, { silent = false, timeoutMs = RPC_TIMEOUT_MS } = {}) {
    const reqSeq = ++snapshotSeq;
    if (!silent) {
      state.busy = true;
      state.banner = null;
      render();
    }
    try {
      const res = await sendRequest('tools/call', { name, arguments: args || {} }, timeoutMs);
      if (disposed) return res;
      if (res && res.structuredContent) {
        applyStructured(res.structuredContent, reqSeq);
      } else if (res && res.isError) {
        state.loading = false;
        const rawText = res.content && res.content[0] && res.content[0].text;
        state.banner = rawText ? { kind: 'err', text: String(rawText) } : { kind: 'err', key: 'bannerOperationFailed' };
        render();
      } else if (state.loading) {
        state.loading = false;
        render();
      }
      return res;
    } catch (err) {
      if (!disposed) {
        state.loading = false;
        if (!silent) {
          state.banner = err && err.message ? { kind: 'err', text: String(err.message) } : { kind: 'err', key: 'bannerRequestFailed' };
          render();
        } else if (state.loading) {
          render();
        }
      }
      throw err;
    } finally {
      if (!silent && !disposed) {
        state.busy = false;
        render();
      }
    }
  }

  async function openExternalUrl(url) {
    if (!isTrustedGoogleAuthUrl(url)) {
      state.banner = { kind: 'err', key: 'bannerUntrustedOpenUrl' };
      render();
      return;
    }
    try {
      const res = await sendRequest('ui/open-link', { url });
      if (res && res.isError) {
        state.banner = { kind: 'info', key: 'bannerBrowserDidNotOpen' };
        render();
      }
    } catch {
      state.banner = { kind: 'info', key: 'bannerBrowserDidNotOpen' };
      render();
    }
  }

  async function onSignIn() {
    const acceptTerms = state.acceptTerms === true;
    state.acceptTerms = false;
    clearManualCopyState();
    // Do not auto-launch the OS default browser; let the user choose
    // "Open Google Sign-In" or "Copy Link" on the pending sign-in card (#32).
    await callTool('gemini_account_ui_action', { action: 'login', accept_terms: acceptTerms });
  }

  function copyWithExecCommand(text) {
    if (typeof document.execCommand !== 'function' || !document.body) return false;
    const prevFocus = document.activeElement;
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-9999px';
    area.style.left = '-9999px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    let copied = false;
    try {
      area.focus();
      area.select();
      if (typeof area.setSelectionRange === 'function') {
        area.setSelectionRange(0, text.length);
      }
      copied = document.execCommand('copy') === true;
    } catch {
      copied = false;
    } finally {
      try { area.remove(); } catch {}
      try {
        if (prevFocus && typeof prevFocus.focus === 'function') prevFocus.focus();
      } catch {}
    }
    return copied;
  }

  function createManualCopyBlock(safeAuthUrl) {
    const manualInput = el('input', {
      type: 'text',
      readonly: true,
      value: safeAuthUrl,
      'data-role': 'manual-copy-url',
      'aria-label': t('manualCopyAriaLabel'),
      onfocus: (e) => {
        try { e.target.select(); } catch {}
      },
      onclick: (e) => {
        try { e.target.select(); } catch {}
      },
    });
    return el('div', { class: 'input-row', 'data-role': 'manual-copy-wrap' }, manualInput);
  }

  async function onCopySignInUrl(safeAuthUrl, flowId) {
    if (!isTrustedGoogleAuthUrl(safeAuthUrl)) {
      state.banner = { kind: 'err', key: 'bannerUntrustedCopyUrl' };
      updateBannerOnly();
      return;
    }
    let copied = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(safeAuthUrl);
        copied = true;
      } catch {
        copied = false;
      }
    }
    if (!copied) {
      copied = copyWithExecCommand(safeAuthUrl);
    }
    if (disposed) return;
    const currentFlowId = state.pendingLogin && state.pendingLogin.flowId;
    if (!currentFlowId || currentFlowId !== flowId || state.pendingLogin.state === 'finalizing') return;

    const btn = root.querySelector('[data-role="copy-link-btn"]');
    if (copied) {
      state.manualCopyFlowId = null;
      const existingManual = root.querySelector('[data-role="manual-copy-wrap"]');
      if (existingManual) existingManual.remove();
      state.copiedFlowId = flowId;
      if (btn) btn.textContent = t('copied');
      clearCopiedResetTimer();
    if (agyCliCopiedTimer) {
      clearTimeout(agyCliCopiedTimer);
      agyCliCopiedTimer = null;
    }
    if (agyBridgeCopiedTimer) {
      clearTimeout(agyBridgeCopiedTimer);
      agyBridgeCopiedTimer = null;
    }
      copiedResetTimer = setTimeout(() => {
        copiedResetTimer = null;
        if (disposed) return;
        if (state.copiedFlowId === flowId) state.copiedFlowId = null;
        const activeBtn = root.querySelector('[data-role="copy-link-btn"]');
        if (activeBtn) activeBtn.textContent = t('copyLink');
      }, COPIED_LABEL_MS);
      state.banner = { kind: 'ok', key: 'bannerUrlCopied' };
      updateBannerOnly();
      return;
    }

    state.copiedFlowId = null;
    if (btn) btn.textContent = t('copyLink');
    state.manualCopyFlowId = flowId;
    state.banner = { kind: 'info', key: 'bannerClipboardBlocked' };
    const card = root.querySelector('[data-role="pending-login-card"]');
    if (card && !card.querySelector('[data-role="manual-copy-wrap"]')) {
      const manualBlock = createManualCopyBlock(safeAuthUrl);
      const detailsNode = card.querySelector('details');
      if (detailsNode) card.insertBefore(manualBlock, detailsNode);
      else card.appendChild(manualBlock);
      const inputEl = manualBlock.querySelector('[data-role="manual-copy-url"]');
      try {
        inputEl && inputEl.focus();
        inputEl && inputEl.select();
      } catch {}
    }
    updateBannerOnly();
  }

  async function onSubmitCallback() {
    const val = (state.callbackInput || '').trim();
    if (!val || state.busy) return;
    const flowId = state.pendingLogin && state.pendingLogin.flowId;
    const res = await callTool(
      'gemini_account_ui_action',
      {
        action: 'complete_callback',
        ...(flowId ? { flow_id: flowId } : {}),
        callback_url: val,
      },
      { timeoutMs: CALLBACK_RPC_TIMEOUT_MS },
    );
    if (res && res.structuredContent && res.structuredContent.signedIn) {
      state.callbackInput = '';
      render();
    }
  }

  async function onCancelLogin() {
    const flowId = state.pendingLogin && state.pendingLogin.flowId;
    state.acceptTerms = false;
    state.callbackInput = '';
    clearManualCopyState();
    await callTool('gemini_account_ui_action', { action: 'cancel_login', ...(flowId ? { flow_id: flowId } : {}) });
  }

  function snapshotMatchesCurrent(snap) {
    if (!snap || !state.signedIn) return false;
    if (snap.accountEpoch !== state.accountEpoch) return false;
    if (snap.serverInstanceId && state.serverInstanceId && snap.serverInstanceId !== state.serverInstanceId) return false;
    return true;
  }

  async function onLogout() {
    if (state.busy) return;
    if (!snapshotMatchesCurrent(state.confirmLogoutSnapshot)) {
      state.confirmLogoutSnapshot = {
        accountEpoch: state.accountEpoch,
        serverInstanceId: state.serverInstanceId,
      };
      state.confirmTermsSnapshot = null;
      state.confirmHistorySnapshot = null;
      state.confirmClearConversationsSnapshot = null;
      render();
      return;
    }
    const snap = state.confirmLogoutSnapshot;
    state.confirmLogoutSnapshot = null;
    await callTool('gemini_account_ui_action', {
      action: 'logout',
      expected_account_epoch: snap.accountEpoch,
      ...(snap.serverInstanceId ? { expected_server_instance_id: snap.serverInstanceId } : {}),
    });
  }

  async function onAcceptTerms() {
    if (state.busy) return;
    if (!snapshotMatchesCurrent(state.confirmTermsSnapshot)) {
      state.confirmTermsSnapshot = {
        accountEpoch: state.accountEpoch,
        serverInstanceId: state.serverInstanceId,
      };
      state.confirmLogoutSnapshot = null;
      state.confirmHistorySnapshot = null;
      state.confirmClearConversationsSnapshot = null;
      render();
      return;
    }
    const snap = state.confirmTermsSnapshot;
    state.confirmTermsSnapshot = null;
    try {
      await callTool(
        'gemini_account_ui_action',
        {
          action: 'accept_terms',
          confirmed: true,
          expected_account_epoch: snap.accountEpoch,
          ...(snap.serverInstanceId ? { expected_server_instance_id: snap.serverInstanceId } : {}),
        },
        { timeoutMs: TERMS_RPC_TIMEOUT_MS },
      );
    } catch {
      // Re-sync account state so any receipt saved before a host RPC timeout is reflected cleanly.
      callTool('gemini_account_ui_action', { action: 'poll' }, { silent: true }).catch(() => {});
    }
  }

  async function onToggleFeature(featureId, nextEnabled) {
    if (state.busy) return;
    await callTool('gemini_account_ui_action', {
      action: 'set_feature',
      feature: featureId,
      enabled: Boolean(nextEnabled),
    });
  }

  async function onCheckPrivacy() {
    if (state.busy || !state.signedIn) return;
    try {
      const res = await callTool('gemini_account_ui_action', { action: 'check_privacy' }, { timeoutMs: TERMS_RPC_TIMEOUT_MS });
      if (!disposed && state.connectionMode === 'direct' && state.signedIn) {
        const incomplete = Boolean(res && res.isError) || !state.history.checked || !state.memory.checked;
        if (state.privacyCheckIncomplete !== incomplete) {
          state.privacyCheckIncomplete = incomplete;
          render();
        }
      }
    } catch {
      if (!disposed && state.connectionMode === 'direct' && state.signedIn) {
        state.privacyCheckIncomplete = !state.history.checked || !state.memory.checked;
        render();
      }
    }
  }

  async function onToggleHistory(nextEnabled, source = 'account') {
    if (state.busy || !state.signedIn || typeof nextEnabled !== 'boolean') return;
    const currentConfirm = state.confirmHistorySnapshot;
    const confirmedSame =
      snapshotMatchesCurrent(currentConfirm) &&
      currentConfirm.enabled === nextEnabled &&
      currentConfirm.source === source;
    if (!confirmedSame) {
      state.confirmHistorySnapshot = {
        accountEpoch: state.accountEpoch,
        serverInstanceId: state.serverInstanceId,
        enabled: nextEnabled,
        source,
      };
      state.confirmTermsSnapshot = null;
      state.confirmLogoutSnapshot = null;
      state.confirmClearConversationsSnapshot = null;
      render();
      return;
    }
    const snap = state.confirmHistorySnapshot;
    state.confirmHistorySnapshot = null;
    try {
      await callTool(
        'gemini_account_ui_action',
        {
          action: 'set_history',
          enabled: snap.enabled,
          confirmed: true,
          expected_account_epoch: snap.accountEpoch,
          ...(snap.serverInstanceId ? { expected_server_instance_id: snap.serverInstanceId } : {}),
        },
        { timeoutMs: TERMS_RPC_TIMEOUT_MS },
      );
    } catch {
      callTool('gemini_account_ui_action', { action: 'poll' }, { silent: true }).catch(() => {});
    }
  }

  async function onTurnOffMemory() {
    if (state.busy || !state.signedIn) return;
    await callTool(
      'gemini_account_ui_action',
      {
        action: 'set_memory',
        enabled: false,
        confirmed: true,
        expected_account_epoch: state.accountEpoch,
        ...(state.serverInstanceId ? { expected_server_instance_id: state.serverInstanceId } : {}),
      },
      { timeoutMs: TERMS_RPC_TIMEOUT_MS },
    );
  }

  async function onCountConversations() {
    if (state.busy || !state.signedIn) return;
    await callTool('gemini_account_ui_action', { action: 'count_conversations' }, { timeoutMs: TERMS_RPC_TIMEOUT_MS });
  }

  async function onClearAllConversations() {
    if (state.busy || !state.signedIn) return;
    if (!snapshotMatchesCurrent(state.confirmClearConversationsSnapshot)) {
      state.confirmClearConversationsSnapshot = {
        accountEpoch: state.accountEpoch,
        serverInstanceId: state.serverInstanceId,
      };
      state.confirmTermsSnapshot = null;
      state.confirmLogoutSnapshot = null;
      state.confirmHistorySnapshot = null;
      state.openDetails.clearConversations = true;
      render();
      return;
    }
    const snap = state.confirmClearConversationsSnapshot;
    state.confirmClearConversationsSnapshot = null;
    try {
      await callTool(
        'gemini_account_ui_action',
        {
          action: 'clear_all_conversations',
          confirmed: true,
          expected_account_epoch: snap.accountEpoch,
          ...(snap.serverInstanceId ? { expected_server_instance_id: snap.serverInstanceId } : {}),
        },
        { timeoutMs: CONVERSATIONS_RPC_TIMEOUT_MS },
      );
    } catch {
      callTool('gemini_account_ui_action', { action: 'poll' }, { silent: true }).catch(() => {});
    }
  }

  async function openHistoryActivityLink() {
    if (!isTrustedHistoryActivityUrl(GOOGLE_HISTORY_ACTIVITY_URL)) {
      state.banner = { kind: 'err', key: 'bannerUntrustedOpenUrl' };
      render();
      return;
    }
    try {
      const res = await sendRequest('ui/open-link', { url: GOOGLE_HISTORY_ACTIVITY_URL });
      if (res && res.isError) {
        state.banner = { kind: 'info', key: 'historyOpenActivityFailed' };
        render();
      }
    } catch {
      state.banner = { kind: 'info', key: 'historyOpenActivityFailed' };
      render();
    }
  }

  async function onSetDefaultModel(modelId) {
    if (state.busy || !modelId) return;
    await callTool('gemini_account_ui_action', {
      action: 'set_default_model',
      model: String(modelId),
    });
  }

  async function onResetFeatures() {
    if (state.busy) return;
    await callTool('gemini_account_ui_action', { action: 'reset_features' });
  }

  async function onSetConnectionMode(mode) {
    if (state.busy || (mode !== 'direct' && mode !== 'gateway') || state.connectionMode === mode) return;
    if (state.antigravityRouting && state.antigravityRouting.supported && state.antigravityRouting.managedByPlugin) return;
    state.confirmLogoutSnapshot = null;
    state.confirmTermsSnapshot = null;
    state.confirmHistorySnapshot = null;
    state.confirmAntigravityAction = null;
    await callTool('gemini_account_ui_action', {
      action: 'set_connection_mode',
      connection_mode: mode,
    });
  }

  async function onSaveGatewayConfig() {
    if (state.busy) return;
    const urlVal = (state.gatewayUrlInput || '').trim();
    if (!urlVal) {
      state.banner = { kind: 'err', key: 'gatewayUrlRequired' };
      render();
      return;
    }
    const keyVal = (state.gatewayApiKeyInput || '').trim();
    const clearKey = Boolean(state.gatewayClearApiKey && !keyVal);
    const res = await callTool('gemini_account_ui_action', {
      action: 'save_gateway_config',
      gateway_url: urlVal,
      ...(keyVal ? { gateway_api_key: keyVal } : {}),
      ...(clearKey ? { clear_api_key: true } : {}),
      test_connection: true,
    });
    if (res && res.structuredContent && res.structuredContent.gateway && res.structuredContent.gateway.configured) {
      state.gatewayUrlInput = res.structuredContent.gateway.url || '';
      state.gatewayApiKeyInput = '';
      state.gatewayClearApiKey = false;
      state.gatewayDirty = false;
      render();
    }
  }

  async function onTestGatewayConnection() {
    if (state.busy) return;
    await callTool('gemini_account_ui_action', { action: 'test_gateway_connection' });
  }

  async function onClearGatewayConfig() {
    if (state.busy) return;
    state.confirmAntigravityAction = null;
    const res = await callTool('gemini_account_ui_action', { action: 'clear_gateway_config' });
    if (res && !res.isError) {
      state.gatewayUrlInput = '';
      state.gatewayApiKeyInput = '';
      state.gatewayClearApiKey = false;
      state.gatewayDirty = false;
      render();
    }
  }

  function antigravitySnapshotMatchesCurrent(snap) {
    return Boolean(
      snap &&
      state.antigravityRouting &&
      snap.connectionMode === state.connectionMode &&
      (state.connectionMode === 'gateway' || snap.accountEpoch === state.accountEpoch) &&
      snap.serverInstanceId === state.serverInstanceId &&
      snap.gatewayFingerprint === (state.antigravityRouting.gatewayFingerprint || null) &&
      snap.managedFingerprint === (state.antigravityRouting.managedFingerprint || null) &&
      snap.ownershipState === (state.antigravityRouting.ownershipState || null)
    );
  }

  async function onRefreshAntigravityRouting() {
    if (state.busy) return;
    state.confirmAntigravityAction = null;
    await callTool('gemini_account_ui_action', { action: 'refresh_antigravity_routing' });
  }

  async function onCopyAgyCliCommand() {
    const cmd = 'npx -y mcp-gemini-app antigravity-routing disable';
    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(cmd);
        copied = true;
      }
    } catch {}
    if (!copied) copied = copyWithExecCommand(cmd);
    if (!copied || disposed) return;
    state.agyCliCopied = true;
    if (agyCliCopiedTimer) clearTimeout(agyCliCopiedTimer);
    agyCliCopiedTimer = setTimeout(() => {
      agyCliCopiedTimer = null;
      if (!disposed) {
        state.agyCliCopied = false;
        render();
      }
    }, COPIED_LABEL_MS);
    render();
  }

  async function onCopyAgyBridgeCommand() {
    const cmd = 'npx -y mcp-gemini-app proxy';
    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(cmd);
        copied = true;
      }
    } catch {}
    if (!copied) copied = copyWithExecCommand(cmd);
    if (!copied || disposed) return;
    state.agyBridgeCopied = true;
    if (agyBridgeCopiedTimer) clearTimeout(agyBridgeCopiedTimer);
    agyBridgeCopiedTimer = setTimeout(() => {
      agyBridgeCopiedTimer = null;
      if (!disposed) {
        state.agyBridgeCopied = false;
        render();
      }
    }, COPIED_LABEL_MS);
    render();
  }

  async function onEnableAntigravityRouting() {
    if (state.busy) return;
    const agy = state.antigravityRouting;
    const snap = state.confirmAntigravityAction;
    if (!antigravitySnapshotMatchesCurrent(snap) || snap.kind !== 'enable') {
      state.confirmAntigravityAction = {
        kind: 'enable',
        connectionMode: state.connectionMode,
        accountEpoch: state.accountEpoch,
        serverInstanceId: state.serverInstanceId,
        gatewayFingerprint: agy?.gatewayFingerprint || null,
        managedFingerprint: agy?.managedFingerprint || null,
        ownershipState: agy?.ownershipState || null,
      };
      state.confirmLogoutSnapshot = null;
      state.confirmTermsSnapshot = null;
      state.confirmHistorySnapshot = null;
      state.confirmClearConversationsSnapshot = null;
      render();
      return;
    }
    const wasAlreadyEnabled = Boolean(agy && agy.enabled);
    state.confirmAntigravityAction = null;
    try {
      const res = await callTool(
        'gemini_account_ui_action',
        {
          action: 'enable_antigravity_routing',
          confirmed: true,
          expected_connection_mode: snap.connectionMode,
          ...(snap.connectionMode !== 'gateway' && typeof snap.accountEpoch === 'number'
            ? { expected_account_epoch: snap.accountEpoch }
            : {}),
          ...(snap.serverInstanceId ? { expected_server_instance_id: snap.serverInstanceId } : {}),
          ...(snap.gatewayFingerprint ? { expected_gateway_fingerprint: snap.gatewayFingerprint } : {}),
          ...(snap.managedFingerprint ? { expected_managed_fingerprint: snap.managedFingerprint } : {}),
          ...(snap.ownershipState ? { expected_ownership_state: snap.ownershipState } : {}),
        },
        { timeoutMs: ANTIGRAVITY_RPC_TIMEOUT_MS },
      );
      const afterAgy = res?.structuredContent?.antigravityRouting;
      if (!disposed && res && !res.isError && afterAgy?.enabled) {
        if (afterAgy.restartRequired !== false) {
          state.antigravityPendingRestart = afterAgy.restartKind || (wasAlreadyEnabled ? 'synced' : 'enabled');
          state.antigravityRestartDismissed = false;
          state.banner = null;
          render();
          if (typeof window.scrollTo === 'function') {
            try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch {}
          }
        }
      }
    } catch {
      callTool('gemini_account_ui_action', { action: 'refresh_antigravity_routing' }, { silent: true }).catch(() => {});
    }
  }

  async function onDisableAntigravityRouting(force = false) {
    if (state.busy) return;
    const agy = state.antigravityRouting;
    const wasActive = Boolean(agy && (agy.enabled || agy.managedByPlugin));
    const applyDisableRestartState = (res) => {
      const afterAgy = res && res.structuredContent && res.structuredContent.antigravityRouting;
      const didRestore = Boolean(
        !disposed &&
        res &&
        !res.isError &&
        wasActive &&
        res.structuredContent?.noticeKind !== 'info' &&
        afterAgy &&
        !afterAgy.enabled &&
        !afterAgy.managedByPlugin
      );
      if (didRestore && afterAgy.restartRequired !== false) {
        state.antigravityPendingRestart = afterAgy.restartKind || 'disabled';
        state.antigravityRestartDismissed = false;
        state.banner = null;
        render();
        if (typeof window.scrollTo === 'function') {
          try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch {}
        }
      }
    };
    if (force) {
      const snap = state.confirmAntigravityAction;
      if (!antigravitySnapshotMatchesCurrent(snap) || snap.kind !== 'force_disable') {
        state.confirmAntigravityAction = {
          kind: 'force_disable',
          connectionMode: state.connectionMode,
          accountEpoch: state.accountEpoch,
          serverInstanceId: state.serverInstanceId,
          gatewayFingerprint: agy?.gatewayFingerprint || null,
          managedFingerprint: agy?.managedFingerprint || null,
          ownershipState: agy?.ownershipState || null,
        };
        state.confirmLogoutSnapshot = null;
        state.confirmTermsSnapshot = null;
        state.confirmHistorySnapshot = null;
        render();
        return;
      }
      state.confirmAntigravityAction = null;
      const res = await callTool('gemini_account_ui_action', {
        action: 'disable_antigravity_routing',
        force: true,
        confirmed: true,
        ...(snap.serverInstanceId ? { expected_server_instance_id: snap.serverInstanceId } : {}),
        ...(snap.managedFingerprint ? { expected_managed_fingerprint: snap.managedFingerprint } : {}),
        ...(snap.ownershipState ? { expected_ownership_state: snap.ownershipState } : {}),
      });
      applyDisableRestartState(res);
      return;
    }
    state.confirmAntigravityAction = null;
    const res = await callTool('gemini_account_ui_action', {
      action: 'disable_antigravity_routing',
      force: false,
      ...(state.serverInstanceId ? { expected_server_instance_id: state.serverInstanceId } : {}),
      ...(agy?.managedFingerprint ? { expected_managed_fingerprint: agy.managedFingerprint } : {}),
      ...(agy?.ownershipState ? { expected_ownership_state: agy.ownershipState } : {}),
    });
    applyDisableRestartState(res);
  }

  function renderAntigravityRestartCallout() {
    if (!state.antigravityPendingRestart || state.antigravityRestartDismissed) return null;
    const titleKey = state.antigravityPendingRestart === 'disabled'
      ? 'agyRoutingRestartDisabledTitle'
      : state.antigravityPendingRestart === 'synced'
        ? 'agyRoutingRestartSyncedTitle'
        : 'agyRoutingRestartEnabledTitle';
    const titleText = t(titleKey);
    return el('div', { class: 'agy-restart-callout', role: 'alert', 'data-role': 'agy-top-restart-callout' },
      el('div', { class: 'agy-restart-head' },
        el('span', { class: 'agy-restart-icon', 'aria-hidden': 'true' }, '↻'),
        el('div', { class: 'agy-restart-copy' },
          el('div', { class: 'agy-restart-badge' },
            el('span', { class: 'agy-pulse-dot', 'aria-hidden': 'true' }),
            t('agyRoutingRestartBadge'),
          ),
          el('div', { class: 'agy-restart-title' }, titleText),
          el('div', { class: 'agy-restart-desc' }, t('agyRoutingRestartActionDesc')),
        ),
        el('button', {
          type: 'button',
          class: 'sm agy-dismiss-btn',
          'data-role': 'agy-restart-dismiss-btn',
          onclick: () => { state.antigravityRestartDismissed = true; render(); },
        }, t('agyRoutingRestartDismiss')),
      ),
      el('div', { class: 'agy-kbd-row' },
        el('span', { class: 'agy-kbd-item' }, el('kbd', { class: 'kbd' }, '⌘Q'), t('agyRoutingKbdMac')),
        el('span', { class: 'agy-kbd-item' }, el('kbd', { class: 'kbd' }, 'Alt+F4'), t('agyRoutingKbdWin')),
      ),
      el('div', { class: 'agy-restart-foot' },
        el('span', null, t('agyRoutingRestartManualNote')),
      ),
    );
  }

  function renderAntigravityRoutingCard() {
    const agy = state.antigravityRouting;
    if (!agy || !agy.supported) return null;
    const isGateway = state.connectionMode === 'gateway';
    const gw = state.gateway || {};
    const overrides = agy.overrides || {};
    const bridge = agy.directBridge || null;
    const inProcessBridge = Boolean(bridge && bridge.inProcessSupported);
    const isPendingRestart = state.antigravityPendingRestart !== null;

    let pillClass = 'muted';
    let pillText = t('agyRoutingPillDisabled');
    if (agy.configCorrupt) {
      pillClass = 'err';
      pillText = t('agyRoutingPillCorrupt');
    } else if (agy.ownershipCorrupt || agy.ownershipMismatch) {
      pillClass = 'err';
      pillText = t('agyRoutingPillOwnershipIssue');
    } else if (agy.unmanagedConflict) {
      pillClass = 'warn';
      pillText = t('agyRoutingPillConflict');
    } else if (agy.externallyModified) {
      pillClass = 'warn';
      pillText = t('agyRoutingPillModified');
    } else if (state.antigravityPendingRestart === 'disabled') {
      pillClass = 'warn';
      pillText = t('agyRoutingRestartBadge');
    } else if (isPendingRestart && agy.enabled) {
      pillClass = 'warn';
      pillText = t('agyRoutingPillEnabled');
    } else if (agy.enabled && agy.managedByPlugin) {
      pillClass = 'ok';
      pillText = t('agyRoutingPillEnabled');
    } else if (agy.enabled) {
      pillClass = 'info';
      pillText = t('agyRoutingPillEnabled');
    }

    const alerts = [];
    if (overrides.adminSettingsState === 'unreadable') {
      alerts.push(el('div', { class: 'history-notice', 'data-role': 'agy-override-admin' }, t('agyRoutingOverrideAdminUnreadable')));
    } else if (overrides.hasAdminSettings) {
      alerts.push(el('div', { class: 'history-notice', 'data-role': 'agy-override-admin' }, t('agyRoutingOverrideAdmin')));
    }
    if (Array.isArray(overrides.envVars) && overrides.envVars.length > 0) {
      alerts.push(
        el('div', { class: 'history-notice', 'data-role': 'agy-override-env' },
          t('agyRoutingOverrideEnv', { vars: overrides.envVars.join(', ') }),
        ),
      );
    }
    if (agy.configCorrupt) {
      alerts.push(el('div', { class: 'banner err', 'data-role': 'agy-corrupt-banner' }, String(agy.configError || t('agyRoutingPillCorrupt'))));
    }
    if (agy.ownershipMismatch) {
      alerts.push(el('div', { class: 'banner err', 'data-role': 'agy-ownership-mismatch-banner' }, t('agyRoutingOwnershipMismatchBanner')));
    } else if (agy.ownershipCorrupt) {
      alerts.push(el('div', { class: 'banner err', 'data-role': 'agy-ownership-corrupt-banner' }, t('agyRoutingOwnershipCorruptBanner')));
    }
    if (agy.unmanagedConflict && !agy.ownershipMismatch && !agy.ownershipCorrupt) {
      alerts.push(el('div', { class: 'history-notice', 'data-role': 'agy-conflict-banner' }, t('agyRoutingConflictBanner')));
    } else if (agy.externallyModified && !agy.ownershipMismatch && !agy.ownershipCorrupt) {
      alerts.push(el('div', { class: 'history-notice', 'data-role': 'agy-drift-banner' }, t('agyRoutingDriftBanner')));
    }

    const restartCardTitle = state.antigravityPendingRestart === 'disabled'
      ? t('agyRoutingRestartDisabledTitle')
      : state.antigravityPendingRestart === 'enabled'
        ? t('agyRoutingRestartEnabledTitle')
        : state.antigravityPendingRestart === 'synced'
          ? t('agyRoutingRestartSyncedTitle')
          : t('agyRoutingRestartCardTitle');
    const restartStepper = isPendingRestart
      ? el('div', {
          class: 'agy-stepper pending',
          role: 'alert',
          'data-role': 'agy-restart-stepper',
        },
          el('div', { class: 'agy-stepper-head' },
            el('span', { class: 'agy-stepper-icon', 'aria-hidden': 'true' }, '↻'),
            el('div', { class: 'agy-stepper-copy' },
              el('div', { class: 'agy-restart-badge' },
                el('span', { class: 'agy-pulse-dot', 'aria-hidden': 'true' }),
                t('agyRoutingRestartBadge'),
              ),
              el('div', { class: 'agy-stepper-title' }, restartCardTitle),
              el('div', { class: 'agy-stepper-note' }, t('agyRoutingRestartHint')),
              (agy.enabled && !agy.configCorrupt && agy.directBridgeTargetActive === true)
                ? el('div', { class: 'agy-stepper-note' }, t(inProcessBridge ? 'agyRoutingBridgeAutoManagedNote' : 'agyRoutingBridgeKeepRunningNote'))
                : null,
            ),
          ),
          el('div', { class: 'agy-stepper-kbds' },
            el('span', { class: 'agy-kbd-item' }, el('kbd', { class: 'kbd' }, '⌘Q'), t('agyRoutingKbdMac')),
            el('span', { class: 'agy-kbd-item' }, el('kbd', { class: 'kbd' }, 'Alt+F4'), t('agyRoutingKbdWin')),
          ),
        )
      : null;
    const activeBridgeNote = (!restartStepper && agy.enabled && !agy.configCorrupt && agy.directBridgeTargetActive === true)
      ? el('div', { class: 'subtitle', 'data-role': 'agy-bridge-active-note' }, t(inProcessBridge ? 'agyRoutingBridgeAutoManagedNote' : 'agyRoutingBridgeKeepRunningNote'))
      : null;

    const routedModelsSection = Array.isArray(agy.modelIds) && agy.modelIds.length > 0 && !agy.configCorrupt
      ? el('details', {
          class: 'models-details',
          'data-role': 'agy-models-details',
          ...(state.openDetails.agyModels ? { open: true } : {}),
          ontoggle: (e) => {
            state.openDetails.agyModels = Boolean(e.target && e.target.open);
            reportSize();
          },
        },
          el('summary', null, t('agyRoutingModelsLabel', { count: agy.modelIds.length })),
          el('div', { class: 'chips' }, ...agy.modelIds.map((m) => el('span', { class: 'chip' }, String(m)))),
        )
      : null;

    let preEnableHint = null;
    if (!agy.configCorrupt && !agy.unmanagedConflict) {
      if (!isGateway && !agy.enabled && !agy.managedByPlugin) {
        if (!state.signedIn) {
          preEnableHint = el('div', { class: 'subtitle', 'data-role': 'agy-direct-hint' }, t('agyRoutingDirectSignInFirst'));
        } else if (bridge && bridge.portConflict) {
          preEnableHint = el('div', { class: 'history-notice', 'data-role': 'agy-bridge-conflict' }, t('agyRoutingBridgePortConflict'));
        } else if (bridge && bridge.running) {
          preEnableHint = el('div', { class: 'agy-bridge-ready', 'data-role': 'agy-bridge-status' }, el('span', { class: 'dot' }), t('agyRoutingBridgeRunning'));
        } else if (inProcessBridge) {
          preEnableHint = null;
        } else {
          preEnableHint = el('div', { class: 'agy-bridge-box', 'data-role': 'agy-direct-hint' },
            el('div', { class: 'agy-bridge-label' }, t('agyRoutingBridgeStopped')),
            el('div', { class: 'agy-cli-cmd-row' },
              el('code', { class: 'agy-cli-code' }, 'npx -y mcp-gemini-app proxy'),
              el('button', {
                type: 'button',
                class: 'sm',
                'data-role': 'agy-bridge-copy-btn',
                onclick: onCopyAgyBridgeCommand,
              }, state.agyBridgeCopied ? t('agyRoutingCopiedCmd') : t('agyRoutingCopyCmd')),
              el('button', {
                type: 'button',
                class: 'sm',
                'data-role': 'agy-bridge-check-btn',
                disabled: state.busy,
                onclick: onRefreshAntigravityRouting,
              }, t('agyRoutingBridgeCheckBtn')),
            ),
          );
        }
      } else if (isGateway && !gw.configured) {
        preEnableHint = el('div', { class: 'subtitle', 'data-role': 'agy-need-gateway' }, t('agyRoutingNeedGatewayHint'));
      } else if (isGateway && !agy.urlEligible) {
        preEnableHint = el('div', { class: 'history-notice', 'data-role': 'agy-url-ineligible' },
          agy.urlErrorCode === 'ANTIGRAVITY_HTTPS_REQUIRED'
            ? t('agyRoutingHttpsRequiredHint')
            : String(agy.urlErrorMessage || t('agyRoutingHttpsRequiredHint')),
        );
      } else if (isGateway && !agy.hasGatewayApiKey) {
        preEnableHint = el('div', { class: 'subtitle', 'data-role': 'agy-need-apikey' }, t('agyRoutingNeedApiKeyHint'));
      }
    }

    const confirmingEnable = Boolean(
      antigravitySnapshotMatchesCurrent(state.confirmAntigravityAction) &&
      state.confirmAntigravityAction.kind === 'enable'
    );
    const confirmingForce = Boolean(
      antigravitySnapshotMatchesCurrent(state.confirmAntigravityAction) &&
      state.confirmAntigravityAction.kind === 'force_disable'
    );

    const confirmBlock = confirmingEnable
      ? el('div', { class: 'history-notice', 'data-role': 'agy-confirm-enable-box' },
          el('div', { class: 'agy-confirm-title' }, t('agyRoutingConfirmTitle')),
          el('ul', { class: 'agy-confirm-list' },
            el('li', null, t(isGateway ? 'agyRoutingConfirmItem1' : 'agyRoutingConfirmDirectItem1')),
            el('li', null, t('agyRoutingConfirmItem2')),
            el('li', null, t(isGateway ? 'agyRoutingConfirmItem3' : 'agyRoutingConfirmDirectItem3')),
            el('li', null, el('strong', null, t('agyRoutingConfirmItem4'))),
          ),
          el('div', { class: 'btn-row', style: 'margin-top:6px' },
            el('button', {
              type: 'button',
              class: 'primary sm',
              'data-role': 'antigravity-confirm-enable-btn',
              disabled: state.busy || !agy.canEnable || (isGateway && state.gatewayDirty),
              onclick: onEnableAntigravityRouting,
            }, t('agyRoutingConfirmEnableBtn')),
            el('button', {
              type: 'button',
              class: 'sm',
              disabled: state.busy,
              onclick: () => { state.confirmAntigravityAction = null; render(); scheduleAutoRefresh(); },
            }, t('cancel')),
          ),
        )
      : confirmingForce
        ? el('div', { class: 'history-confirm', 'data-role': 'agy-confirm-force-box' },
            el('div', null, t('agyRoutingConfirmForceDesc')),
            el('div', { class: 'btn-row', style: 'margin-top:6px' },
              el('button', {
                type: 'button',
                class: 'danger sm',
                'data-role': 'antigravity-confirm-force-disable-btn',
                disabled: state.busy,
                onclick: () => onDisableAntigravityRouting(true),
              }, t('agyRoutingConfirmForceBtn')),
              el('button', {
                type: 'button',
                class: 'sm',
                disabled: state.busy,
                onclick: () => { state.confirmAntigravityAction = null; render(); scheduleAutoRefresh(); },
              }, t('cancel')),
            ),
          )
        : null;

    const actionButtons = [];
    const canShowEnableOrSync = Boolean(
      (isGateway || agy.canEnable) &&
      !agy.configCorrupt &&
      !agy.unmanagedConflict &&
      !agy.externallyModified &&
      !agy.ownershipCorrupt &&
      !agy.ownershipMismatch &&
      !confirmingEnable &&
      !confirmingForce,
    );
    const canShowDisableControls = Boolean(
      (agy.managedByPlugin || agy.enabled) &&
      !agy.configCorrupt &&
      !agy.ownershipCorrupt &&
      !agy.ownershipMismatch &&
      !confirmingForce,
    );
    const pushEnableOrSyncBtn = () => {
      if (!canShowEnableOrSync) return;
      actionButtons.push(
        el('button', {
          type: 'button',
          ...(agy.enabled ? {} : { class: 'primary' }),
          'data-role': agy.enabled ? 'antigravity-sync-btn' : 'antigravity-enable-btn',
          disabled: state.busy || !agy.canEnable || (isGateway && state.gatewayDirty),
          onclick: onEnableAntigravityRouting,
        }, agy.enabled ? t('agyRoutingSyncBtn') : t('agyRoutingEnableBtn')),
      );
    };
    const pushDisableBtn = () => {
      if (!canShowDisableControls) return;
      if (agy.managedByPlugin && !agy.externallyModified) {
        actionButtons.push(
          el('button', {
            type: 'button',
            class: agy.enabled ? 'primary' : 'sm',
            'data-role': 'antigravity-disable-btn',
            disabled: state.busy,
            onclick: () => onDisableAntigravityRouting(false),
          }, t('agyRoutingDisableBtn')),
        );
      } else if (agy.externallyModified) {
        actionButtons.push(
          el('button', {
            type: 'button',
            class: 'danger sm',
            'data-role': 'antigravity-force-disable-btn',
            disabled: state.busy,
            onclick: () => onDisableAntigravityRouting(true),
          }, t('agyRoutingForceDisableBtn')),
        );
      }
    };
    if (agy.enabled) {
      pushDisableBtn();
      pushEnableOrSyncBtn();
    } else {
      pushEnableOrSyncBtn();
      pushDisableBtn();
    }
    if (agy.configCorrupt || agy.ownershipCorrupt || agy.ownershipMismatch || agy.unmanagedConflict || agy.externallyModified) {
      actionButtons.push(
        el('button', {
          type: 'button',
          class: 'sm',
          'data-role': 'antigravity-refresh-btn',
          disabled: state.busy,
          onclick: onRefreshAntigravityRouting,
        }, t('refresh')),
      );
    }

    const cliRecoveryRow = (agy.enabled || agy.managedByPlugin || agy.externallyModified || agy.unmanagedConflict)
      ? el('details', {
          class: 'agy-cli-details',
          'data-role': 'agy-cli-tip',
          ...(state.openDetails.agyCli ? { open: true } : {}),
          ontoggle: (e) => {
            state.openDetails.agyCli = Boolean(e.target && e.target.open);
            reportSize();
          },
        },
          el('summary', null, t('agyRoutingCliTip')),
          el('div', { class: 'agy-cli-cmd-row' },
            el('code', { class: 'agy-cli-code' }, 'npx -y mcp-gemini-app antigravity-routing disable'),
            el('button', {
              type: 'button',
              class: 'sm',
              'data-role': 'agy-cli-copy-btn',
              onclick: onCopyAgyCliCommand,
            }, state.agyCliCopied ? t('agyRoutingCopiedCmd') : t('agyRoutingCopyCmd')),
          ),
        )
      : null;

    const cardClass = 'card' + (
      isPendingRestart
        ? ' agy-card-pending'
        : (agy.enabled && agy.managedByPlugin && !agy.configCorrupt && !agy.externallyModified ? ' agy-card-active' : '')
    );

    return el('div', { class: cardClass, 'data-role': 'antigravity-routing-card' },
      el('div', { class: 'section-head' },
        el('span', { class: 'section-title' }, t('agyRoutingSection')),
        el('span', { class: 'pill ' + pillClass, 'data-role': 'antigravity-routing-pill' }, el('span', { class: 'dot' }), pillText),
      ),
      el('div', { class: 'subtitle' }, t(!isGateway && inProcessBridge ? 'agyRoutingDirectIntro' : 'agyRoutingIntro')),
      ...alerts,
      restartStepper,
      activeBridgeNote,
      preEnableHint,
      confirmBlock,
      actionButtons.length ? el('div', { class: 'btn-row' }, ...actionButtons) : null,
      routedModelsSection,
      cliRecoveryRow,
    );
  }

  function renderConnectionModeBar(disabled) {
    const isGateway = state.connectionMode === 'gateway';
    const targetMode = isGateway ? 'direct' : 'gateway';
    const agy = state.antigravityRouting;
    const lockedByRouting = Boolean(
      agy && agy.supported && (
        typeof agy.modeSwitchLocked === 'boolean'
          ? agy.modeSwitchLocked
          : (agy.managedByPlugin && state.features?.profile === 'antigravity')
      ),
    );
    const btnDisabled = Boolean(disabled || lockedByRouting);
    return el('div', { class: 'mode-bar' + (lockedByRouting ? ' locked' : ''), 'data-role': 'connection-mode-bar' },
      el('div', { class: 'mode-bar-row' },
        el('div', { class: 'mode-current' },
          el('span', { class: 'section-title' }, t('connectionModeLabel')),
          el('span', { class: 'pill info mode-active-pill', 'data-role': 'active-connection-mode' },
            el('span', { class: 'dot' }),
            isGateway ? t('modeGateway') : t('modeDirectOAuth'),
          ),
        ),
        el('button', {
          type: 'button',
          class: 'sm mode-switch-action',
          'data-role': 'mode-btn',
          'data-mode': targetMode,
          disabled: btnDisabled,
          onclick: () => onSetConnectionMode(targetMode),
        }, isGateway ? t('modeSwitchToDirect') : t('modeSwitchToGateway')),
      ),
      lockedByRouting
        ? el('div', { class: 'mode-lock-note', 'data-role': 'connection-mode-locked-note' }, t('modeSwitchLockedByRouting'))
        : null,
    );
  }

  // Direct OAuth mode only: silently checks History + Memory and only renders
  // actionable warning cards when History is OFF or Memory is ON.
  // Gateway mode renders no warning cards here at all.
  function renderDirectPrivacyAlerts() {
    if (state.connectionMode === 'gateway' || !state.signedIn) return [];
    const cards = [];
    const h = state.history || { checked: false, enabled: null, checkedAt: null };
    const m = state.memory || { checked: false, enabled: null, checkedAt: null };
    if (h.checked && h.enabled === false) {
      const confirmingAlertOn =
        snapshotMatchesCurrent(state.confirmHistorySnapshot) &&
        state.confirmHistorySnapshot.enabled === true &&
        state.confirmHistorySnapshot.source === 'alert';
      cards.push(
        el('div', { class: 'card', 'data-role': 'history-off-card' },
          el('div', { class: 'section-head' },
            el('span', { class: 'section-title' }, t('historyOffTitle')),
            el('span', { class: 'pill warn', 'data-role': 'history-status', 'data-history-state': 'off' }, t('historyLabelOff')),
          ),
          el('div', { class: 'history-confirm', 'data-role': 'history-off-warning' }, t('historyOffWarning')),
          confirmingAlertOn
            ? el('div', { class: 'history-notice', 'data-role': 'history-off-confirm-note' }, t('historyConfirmOnDesc'))
            : null,
          el('div', { class: 'btn-row' },
            el('button', {
              type: 'button',
              class: 'primary sm',
              'data-role': 'history-turn-on-btn',
              disabled: state.busy,
              onclick: () => onToggleHistory(true, 'alert'),
            }, confirmingAlertOn ? t('historyConfirmTurnOn') : t('historyTurnOnBtn')),
            confirmingAlertOn
              ? el('button', {
                  type: 'button',
                  class: 'sm',
                  'data-role': 'history-off-cancel-btn',
                  disabled: state.busy,
                  onclick: () => { state.confirmHistorySnapshot = null; render(); },
                }, t('cancel'))
              : null,
            el('button', {
              type: 'button',
              class: 'sm',
              'data-role': 'history-activity-btn',
              onclick: openHistoryActivityLink,
            }, t('historyOpenActivityBtn')),
            el('button', {
              type: 'button',
              class: 'sm',
              'data-role': 'privacy-recheck-btn',
              disabled: state.busy,
              onclick: onCheckPrivacy,
            }, t('privacyRecheckBtn')),
          ),
        ),
      );
    }
    if (m.checked && m.enabled === true) {
      cards.push(
        el('div', { class: 'card', 'data-role': 'memory-on-card' },
          el('div', { class: 'section-head' },
            el('span', { class: 'section-title' }, t('memoryOnTitle')),
            el('span', { class: 'pill warn', 'data-role': 'memory-status', 'data-memory-state': 'on' }, 'ON'),
          ),
          el('div', { class: 'history-confirm', 'data-role': 'memory-on-warning' }, t('memoryOnWarning')),
          el('div', { class: 'btn-row' },
            el('button', {
              type: 'button',
              class: 'danger sm',
              'data-role': 'memory-turn-off-btn',
              disabled: state.busy,
              onclick: onTurnOffMemory,
            }, t('memoryTurnOffBtn')),
            el('button', {
              type: 'button',
              class: 'sm',
              'data-role': 'privacy-recheck-btn',
              disabled: state.busy,
              onclick: onCheckPrivacy,
            }, t('privacyRecheckBtn')),
          ),
        ),
      );
    }
    if (state.privacyCheckIncomplete && (!h.checked || !m.checked)) {
      cards.push(
        el('div', { class: 'card', 'data-role': 'privacy-incomplete-card' },
          el('div', { class: 'section-head' },
            el('span', { class: 'section-title' }, t('privacyCheckIncompleteTitle')),
            el('span', { class: 'pill warn', 'data-role': 'privacy-incomplete-pill' }, '?'),
          ),
          el('div', { class: 'history-confirm', 'data-role': 'privacy-incomplete-warning' }, t('privacyCheckIncompleteBody')),
          el('div', { class: 'btn-row' },
            el('button', {
              type: 'button',
              class: 'sm',
              'data-role': 'privacy-recheck-btn',
              disabled: state.busy,
              onclick: onCheckPrivacy,
            }, t('privacyRecheckBtn')),
          ),
        ),
      );
    }
    return cards;
  }

  function sameGatewayOrigin(a, b) {
    if (!a || !b) return false;
    try {
      return new URL(a).origin === new URL(b).origin;
    } catch {
      return false;
    }
  }

  function renderGatewayConfigCard() {
    const gw = state.gateway || {};
    const hostChanged = Boolean(gw.url && state.gatewayUrlInput.trim() && !sameGatewayOrigin(gw.url, state.gatewayUrlInput.trim()));
    const syncGatewayDirtyDom = () => {
      const testBtn = root.querySelector('[data-role="gateway-test-btn"]');
      if (testBtn) testBtn.disabled = Boolean(state.busy || state.gatewayDirty);
      const refreshBtn = root.querySelector('[data-role="gateway-refresh-btn"]');
      if (refreshBtn) refreshBtn.disabled = Boolean(state.busy || state.gatewayDirty);
      const agyEnableBtn = root.querySelector('[data-role="antigravity-enable-btn"], [data-role="antigravity-sync-btn"], [data-role="antigravity-confirm-enable-btn"]');
      if (agyEnableBtn) agyEnableBtn.disabled = Boolean(state.busy || state.gatewayDirty || !(state.antigravityRouting && state.antigravityRouting.canEnable));
      const nextHostChanged = Boolean(gw.url && state.gatewayUrlInput.trim() && !sameGatewayOrigin(gw.url, state.gatewayUrlInput.trim()));
      const keyInputEl = root.querySelector('[data-role="gateway-apikey-input"]');
      if (keyInputEl) {
        keyInputEl.setAttribute(
          'placeholder',
          gw.hasApiKey && gw.apiKeyMask && !nextHostChanged
            ? t('gatewayApiKeySavedPlaceholder', { mask: gw.apiKeyMask })
            : t('gatewayApiKeyOptionalPlaceholder'),
        );
      }
      const clearRowEl = root.querySelector('[data-role="gateway-clear-key-row"]');
      if (clearRowEl) {
        const hideClear = Boolean(state.gatewayApiKeyInput || nextHostChanged);
        clearRowEl.style.display = hideClear ? 'none' : '';
        const cb = clearRowEl.querySelector('[data-role="gateway-clear-key-checkbox"]');
        if (cb && hideClear) {
          cb.checked = false;
          state.gatewayClearApiKey = false;
        }
      }
    };
    const urlInput = el('input', {
      type: 'text',
      'data-role': 'gateway-url-input',
      'aria-label': t('gatewayUrlLabel'),
      placeholder: 'http://127.0.0.1:18989',
      value: state.gatewayUrlInput,
      disabled: state.busy || Boolean(state.features && state.features.corrupt),
      oninput: (e) => {
        state.gatewayUrlInput = e.target.value;
        state.gatewayDirty = true;
        syncGatewayDirtyDom();
      },
      onkeydown: (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          onSaveGatewayConfig();
        }
      },
    });
    const keyPlaceholder = gw.hasApiKey && gw.apiKeyMask && !hostChanged
      ? t('gatewayApiKeySavedPlaceholder', { mask: gw.apiKeyMask })
      : t('gatewayApiKeyOptionalPlaceholder');
    const keyInput = el('input', {
      type: 'password',
      'data-role': 'gateway-apikey-input',
      'aria-label': t('gatewayApiKeyLabel'),
      autocomplete: 'off',
      placeholder: keyPlaceholder,
      value: state.gatewayApiKeyInput,
      disabled: state.busy || Boolean(state.features && state.features.corrupt),
      oninput: (e) => {
        state.gatewayApiKeyInput = e.target.value;
        state.gatewayDirty = true;
        if (state.gatewayApiKeyInput) {
          state.gatewayClearApiKey = false;
        }
        syncGatewayDirtyDom();
      },
      onkeydown: (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          onSaveGatewayConfig();
        }
      },
    });
    const clearKeyRow = gw.hasApiKey
      ? el('label', {
          class: 'check-row',
          'data-role': 'gateway-clear-key-row',
          ...(state.gatewayApiKeyInput || hostChanged ? { style: 'display:none' } : {}),
        },
          el('input', {
            type: 'checkbox',
            'data-role': 'gateway-clear-key-checkbox',
            checked: state.gatewayClearApiKey,
            disabled: state.busy,
            onchange: (e) => {
              state.gatewayClearApiKey = Boolean(e.target.checked);
              state.gatewayDirty = true;
              syncGatewayDirtyDom();
            },
          }),
          el('span', null, t('gatewayClearKeyCheckbox')),
        )
      : null;

    return el('div', { class: 'card', 'data-role': 'gateway-config-card' },
      el('div', { class: 'section-head' },
        el('span', { class: 'section-title' }, t('gatewaySection')),
        el('span', { class: 'subtitle' }, 'gemini-app2api'),
      ),
      el('div', { class: 'subtitle' }, t('gatewayIntro')),
      el('div', { class: 'field-group' },
        el('label', { class: 'field-label' }, t('gatewayUrlLabel')),
        urlInput,
      ),
      el('div', { class: 'field-group' },
        el('label', { class: 'field-label' }, t('gatewayApiKeyLabel')),
        keyInput,
      ),
      clearKeyRow,
      el('div', { class: 'btn-row' },
        el('button', {
          type: 'button',
          class: 'primary',
          'data-role': 'gateway-save-btn',
          disabled: state.busy || Boolean(state.features && state.features.corrupt),
          onclick: onSaveGatewayConfig,
        }, state.busy ? t('gatewaySaving') : t('gatewaySaveAndTest')),
        gw.configured
          ? el('button', {
              type: 'button',
              'data-role': 'gateway-test-btn',
              disabled: state.busy || state.gatewayDirty,
              onclick: onTestGatewayConnection,
            }, t('gatewayTestBtn'))
          : null,
        gw.configured
          ? el('button', {
              type: 'button',
              class: 'danger sm',
              'data-role': 'gateway-clear-btn',
              disabled: state.busy,
              onclick: onClearGatewayConfig,
            }, t('gatewayClearBtn'))
          : null,
      ),
      state.directAccountPreserved || state.signedIn ? el('div', { class: 'subtitle' }, t('gatewayDirectPreservedHint')) : null,
    );
  }

  function formatTierDisplayName(tier) {
    const key = String(tier || 'unknown').toLowerCase();
    if (key === 'ultra_neon') return 'Google AI Ultra (Neon)';
    if (key === 'ultra') return 'Google AI Ultra';
    if (key === 'pro') return 'Google AI Pro';
    if (key === 'plus') return 'Google AI Plus';
    if (key === 'free') return 'Free';
    return String(tier || 'Unknown');
  }

  function renderTierQuotaGroup(tierInfo) {
    const rows = [];
    if (Array.isArray(tierInfo.windows) && tierInfo.windows.length > 0) {
      for (const win of tierInfo.windows) {
        const pct = typeof win.avgRemainingPercent === 'number' && Number.isFinite(win.avgRemainingPercent)
          ? Math.max(0, Math.min(100, Math.round(win.avgRemainingPercent)))
          : null;
        const minPct = typeof win.minRemainingPercent === 'number' && Number.isFinite(win.minRemainingPercent)
          ? Math.max(0, Math.min(100, Math.round(win.minRemainingPercent)))
          : pct;
        const fillClass = pct === null ? '' : pct <= 15 ? 'err' : pct <= 35 ? 'warn' : '';
        let track = null;
        if (pct !== null) {
          const fill = el('div', { class: 'bar-fill ' + fillClass });
          fill.style.width = pct + '%';
          track = el('div', { class: 'bar-track' }, fill);
        }
        const valText = pct === null
          ? t('quotaAvailable')
          : win.accountCount > 1
            ? t('gatewayTierAvgMin', { avg: pct, min: minPct })
            : t('quotaPercentLeft', { pct });
        rows.push(
          el('div', { class: 'quota-row' },
            el('div', { class: 'quota-meta' },
              el('span', { class: 'quota-label' }, String(win.label || t('quotaUsageWindow'))),
              el('span', { class: 'quota-val' }, valText),
            ),
            track,
          ),
        );
      }
    } else if (typeof tierInfo.remainingPercentAvg === 'number' && Number.isFinite(tierInfo.remainingPercentAvg)) {
      const pct = Math.max(0, Math.min(100, Math.round(tierInfo.remainingPercentAvg)));
      const minPct = typeof tierInfo.remainingPercentMin === 'number' && Number.isFinite(tierInfo.remainingPercentMin)
        ? Math.max(0, Math.min(100, Math.round(tierInfo.remainingPercentMin)))
        : pct;
      const fillClass = pct <= 15 ? 'err' : pct <= 35 ? 'warn' : '';
      const fill = el('div', { class: 'bar-fill ' + fillClass });
      fill.style.width = pct + '%';
      const valText = tierInfo.remainingPercentCount > 1
        ? t('gatewayTierAvgMin', { avg: pct, min: minPct })
        : t('quotaPercentLeft', { pct });
      rows.push(
        el('div', { class: 'quota-row' },
          el('div', { class: 'quota-meta' },
            el('span', { class: 'quota-label' }, t('quotaUsageWindow')),
            el('span', { class: 'quota-val' }, valText),
          ),
          el('div', { class: 'bar-track' }, fill),
        ),
      );
    } else if (typeof tierInfo.snapshotCount === 'number' && tierInfo.snapshotCount > 0) {
      rows.push(el('div', { class: 'subtitle' }, t('gatewayTierNonPctSnapshot')));
    } else {
      rows.push(el('div', { class: 'subtitle' }, t('gatewayTierNoSnapshot')));
    }

    const totalAcc = tierInfo.accountCount || 0;
    const snapAcc = typeof tierInfo.snapshotCount === 'number' ? tierInfo.snapshotCount : totalAcc;
    const countLabel = snapAcc > 0 && snapAcc < totalAcc
      ? t('gatewayTierAccountsPartial', { total: totalAcc, snaps: snapAcc })
      : t('gatewayTierAccounts', { count: totalAcc });

    return el('div', { class: 'tier-quota-group', 'data-tier': String(tierInfo.tier || 'unknown') },
      el('div', { class: 'tier-quota-head' },
        el('span', { class: 'tier-quota-name' }, formatTierDisplayName(tierInfo.tier)),
        el('span', { class: 'subtitle' }, countLabel),
      ),
      ...rows,
    );
  }

  function renderGatewayPoolCard() {
    const gw = state.gateway || {};
    if (!gw.configured) return null;
    const parsed = gw.quotaParsed;
    const metricNodes = [];
    if (parsed && typeof parsed.ready === 'boolean') {
      metricNodes.push(
        el('div', { class: 'gw-metric-row' },
          el('span', { class: 'gw-metric-label' }, t('gatewayReadyLabel')),
          el('span', { class: 'pill ' + (parsed.ready ? 'ok' : 'warn') }, parsed.ready ? t('gatewayReadyYes') : t('gatewayReadyNo')),
        ),
      );
    }
    if (parsed && typeof parsed.eligibleAccounts === 'number' && typeof parsed.totalAccounts === 'number') {
      metricNodes.push(
        el('div', { class: 'gw-metric-row' },
          el('span', { class: 'gw-metric-label' }, t('gatewayAccountsLabel')),
          el('span', { class: 'gw-metric-val' }, t('gatewayAccountsValue', {
            eligible: parsed.eligibleAccounts,
            total: parsed.totalAccounts,
            verified: typeof parsed.verifiedAccounts === 'number' ? parsed.verifiedAccounts : 0,
          })),
        ),
      );
    }
    const tierGroups = parsed && Array.isArray(parsed.tiers) && parsed.tiers.length > 0
      ? el('div', { class: 'tier-quota-list', 'data-role': 'tier-quota-list' }, ...parsed.tiers.map(renderTierQuotaGroup))
      : null;
    if (!tierGroups && parsed && parsed.subscriptionTiers) {
      metricNodes.push(
        el('div', { class: 'gw-metric-row' },
          el('span', { class: 'gw-metric-label' }, t('gatewayTiersLabel')),
          el('span', { class: 'gw-metric-val' }, String(parsed.subscriptionTiers)),
        ),
      );
    }
    const modelsSection = Array.isArray(gw.models) && gw.models.length
      ? el('details', {
          class: 'models-details',
          'data-role': 'models-details',
          ...(state.openDetails.models ? { open: true } : {}),
          ontoggle: (e) => {
            state.openDetails.models = Boolean(e.target && e.target.open);
            reportSize();
          },
        },
          el('summary', null, t('availableModelsSummary', { count: gw.models.length })),
          el('div', { class: 'chips' }, ...gw.models.map((m) => el('span', { class: 'chip' }, String(m)))),
        )
      : null;

    let bodyNode = null;
    if (gw.error) {
      bodyNode = el('div', { class: 'subtitle' }, gw.error);
    } else if (gw.connected) {
      const noSnapshotsYet = Boolean(parsed && parsed.snapshotCount === 0);
      bodyNode = el('div', { class: 'gw-metrics' },
        ...metricNodes,
        tierGroups,
        noSnapshotsYet ? el('div', { class: 'subtitle' }, t('gatewayNoSnapshotsHint')) : null,
        parsed && parsed.snapshotNote ? el('div', { class: 'subtitle' }, String(parsed.snapshotNote)) : null,
        !parsed && gw.mcpNote ? el('div', { class: 'subtitle' }, String(gw.mcpNote)) : null,
      );
    } else {
      bodyNode = el('div', { class: 'subtitle' }, t('gatewayClickRefresh'));
    }

    return el('div', { class: 'card', 'data-role': 'gateway-pool-card' },
      el('div', { class: 'section-head' },
        el('span', { class: 'section-title' }, t('gatewayPoolSection')),
        el('button', {
          type: 'button',
          class: 'sm',
          'data-role': 'gateway-refresh-btn',
          disabled: state.busy || state.gatewayDirty,
          onclick: () => callTool('gemini_account_ui_action', { action: 'refresh_quota' }),
        }, state.busy ? t('refreshing') : t('refresh')),
      ),
      bodyNode,
      modelsSection,
    );
  }

  function renderWorkerCard() {
    const features = state.features;
    if (!features) return null;
    const workerItem = Array.isArray(features.items) ? features.items.find((i) => i && i.id === 'worker') : null;
    const workerEnabled = workerItem ? Boolean(workerItem.enabled) : true;
    const isGateway = state.connectionMode === 'gateway';
    const gw = state.gateway || {};
    const savedDefault = isGateway
      ? (typeof gw.defaultModel === 'string' && gw.defaultModel ? gw.defaultModel : 'auto')
      : (typeof features.defaultModel === 'string' && features.defaultModel ? features.defaultModel : 'auto');
    const eligible = isGateway
      ? (Array.isArray(gw.models) && gw.models.length > 0 ? gw.models : state.availableModels)
      : (state.signedIn && state.tierConfirmed && state.eligibleModels.length
          ? state.eligibleModels
          : state.availableModels);
    const autoResolved = isGateway
      ? (gw.autoResolvedModel || null)
      : (state.signedIn && state.tierConfirmed ? state.autoResolvedModel : null);
    const autoLabel = isGateway
      ? (autoResolved ? t('workerAutoGatewayDefaultResolved', { model: autoResolved }) : t('workerAutoGatewayDefault'))
      : autoResolved
        ? t('workerAutoByPlanResolved', { model: autoResolved })
        : t('workerAutoByPlan');
    const savedUnavailable = savedDefault !== 'auto' && eligible.indexOf(savedDefault) === -1;

    const seenOpts = new Set(['auto']);
    const optionSpecs = [{ value: 'auto', label: autoLabel }];
    if (savedUnavailable && !seenOpts.has(savedDefault)) {
      seenOpts.add(savedDefault);
      optionSpecs.push({
        value: savedDefault,
        label: isGateway ? savedDefault : t('workerModelUnavailableOpt', { model: savedDefault }),
      });
    }
    for (const id of eligible) {
      if (typeof id !== 'string' || !id || seenOpts.has(id)) continue;
      seenOpts.add(id);
      optionSpecs.push({ value: id, label: id });
    }

    const selectEl = el(
      'select',
      {
        'aria-label': t('workerDefaultModelAria'),
        'data-role': 'worker-default-model',
        disabled: state.busy || Boolean(features.corrupt) || !workerEnabled || (isGateway && !gw.configured),
        onchange: (e) => onSetDefaultModel(e.target.value),
      },
      ...optionSpecs.map((opt) =>
        el('option', { value: opt.value, selected: opt.value === savedDefault }, opt.label),
      ),
    );
    selectEl.value = savedDefault;

    const workerToggle = el('button', {
      type: 'button',
      class: 'switch',
      role: 'switch',
      'data-feature-toggle': 'worker',
      'aria-checked': workerEnabled ? 'true' : 'false',
      'aria-label': t('workerToggleAria'),
      disabled: state.busy || Boolean(features.corrupt),
      onclick: () => onToggleFeature('worker', !workerEnabled),
    }, el('span', { class: 'switch-knob' }));

    return el('div', { class: 'card' },
      el('div', { class: 'section-head' },
        el('span', { class: 'section-title' }, t('workerSection')),
        el('div', { class: 'btn-row' },
          el('span', { class: 'subtitle' }, 'gemini-app-worker'),
          workerToggle,
        ),
      ),
      el('div', { class: 'feature-row' },
        el('div', { class: 'feature-info' },
          el('div', { class: 'feature-name' }, t('workerDefaultModel')),
          el('div', { class: 'feature-desc' }, t('workerDefaultModelDesc')),
        ),
        selectEl,
      ),
      !workerEnabled
        ? el('div', { class: 'subtitle', 'data-role': 'worker-disabled-desc' }, t('workerDisabledDesc'))
        : (!isGateway && savedUnavailable && autoResolved
            ? el('div', { class: 'subtitle' }, t('workerModelFallbackNote', {
                saved: savedDefault,
                tier: (state.tierConfirmed && state.tierLabel) ? state.tierLabel : t('thisPlan'),
                fallback: autoResolved,
              }))
            : null),
    );
  }

  function renderFeaturesCard() {
    const features = state.features;
    if (!features || !Array.isArray(features.items)) return null;
    const toggleItems = features.items.filter((item) => item && item.id !== 'worker');
    if (!toggleItems.length) return null;
    const rows = toggleItems.map((item) => {
      const checked = Boolean(item.enabled);
      const keys = FEATURE_I18N_KEYS[item.id];
      const featureLabel = keys ? t(keys[0]) : String(item.label || item.id);
      const featureDesc = keys ? t(keys[1]) : String(item.description || '');
      const toggle = el('button', {
        type: 'button',
        class: 'switch',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': featureLabel,
        disabled: state.busy || Boolean(features.corrupt),
        onclick: () => onToggleFeature(item.id, !checked),
      }, el('span', { class: 'switch-knob' }));
      return el('div', { class: 'feature-row', 'data-feature': String(item.id) },
        el('div', { class: 'feature-info' },
          el('div', { class: 'feature-name' }, featureLabel),
          el('div', { class: 'feature-desc' }, featureDesc),
        ),
        toggle,
      );
    });
    return el('div', { class: 'card' },
      el('div', { class: 'section-head' },
        el('span', { class: 'section-title' }, t('toolRoutingSection')),
        features.profile && features.profile !== 'default'
          ? el('span', { class: 'subtitle' }, t('profileBadge', { profile: String(features.profile) }))
          : null,
      ),
      features.corrupt
        ? el('div', { class: 'banner err' },
            String(features.errorMessage || t('settingsUnreadable')),
            el('div', { class: 'btn-row', style: 'margin-top:8px' },
              el('button', { type: 'button', class: 'primary sm', disabled: state.busy, onclick: onResetFeatures }, t('resetSettings')),
            ),
          )
        : null,
      el('div', { class: 'feature-list' }, ...rows),
      el('div', { class: 'subtitle' }, t('toolRoutingFoot')),
    );
  }

  function renderQuotaRow(row) {
    const hasPct = typeof row.remainingPercent === 'number' && Number.isFinite(row.remainingPercent);
    const pct = hasPct ? Math.max(0, Math.min(100, Math.round(row.remainingPercent))) : null;
    const fillClass = pct === null ? '' : pct <= 15 ? 'err' : pct <= 35 ? 'warn' : '';
    const rightParts = [];
    if (pct !== null) rightParts.push(t('quotaPercentLeft', { pct }));
    else if (row.valueText) rightParts.push(String(row.valueText));
    if (row.resetText) rightParts.push(t('quotaResets', { reset: String(row.resetText) }));
    let track = null;
    if (pct !== null) {
      const fill = el('div', { class: 'bar-fill ' + fillClass });
      fill.style.width = pct + '%';
      track = el('div', { class: 'bar-track' }, fill);
    }
    return el('div', { class: 'quota-row' },
      el('div', { class: 'quota-meta' },
        el('span', { class: 'quota-label' }, String(row.label || t('quotaUsageWindow'))),
        el('span', { class: 'quota-val' }, rightParts.join(' · ') || t('quotaAvailable')),
      ),
      track,
    );
  }

  function updateBannerOnly() {
    const existing = root.querySelector('[data-role="banner"]');
    if (state.banner) {
      const node = el('div', { class: 'banner ' + state.banner.kind, 'data-role': 'banner' }, resolveBannerText(state.banner));
      if (existing) existing.replaceWith(node);
      else if (root.children.length > 1) root.insertBefore(node, root.children[1]);
      else root.appendChild(node);
    } else if (existing) {
      existing.remove();
    }
    reportSize();
  }

  let updateInfo = null, versionBusy = false, versionTimer = null;
  async function checkRuntime(manual) {
    if (disposed || versionBusy || !initialized) return;
    versionBusy = true;
    if (manual) render();
    try {
      // Do not apply an update response as an account snapshot or modify OAuth state.
      const reply = await sendRequest('tools/call', { name: 'gemini_account_ui_action', arguments: { action: 'check_updates', manual } }, 9000);
      updateInfo = reply?.structuredContent?.update || {};
    } catch { updateInfo = {}; }
    finally {
      versionBusy = false;
      if (!disposed) {
        const old = root.querySelector('[data-role="runtime-update"]');
        if (old && typeof old.replaceWith === 'function') { old.replaceWith(runtimeUpdates()); reportSize(); }
        else if (manual) render();
      }
    }
  }
  function runtimeUpdates() {
    const button = (label, onclick) => el('button', {type:'button',class:'sm',onclick}, label);
    const info = updateInfo;
    return el('div', { class: 'card', 'data-role': 'runtime-update' },
      el('div', { class: 'section-head' }, el('span', {class:'section-title'}, t('updateTitle')),
        el('button', {type:'button',class:'sm',disabled:versionBusy,onclick:()=>checkRuntime(true)}, t(versionBusy ? 'versionChecking' : 'checkVersion'))),
      info && el('div', { class:'subtitle',role:'status'}, info.latest ? t(info.available ? 'versionNew' : 'versionCurrent', info) : t('versionOffline')),
      el('div', { class:'subtitle' }, t('versionGuide')),
      el('div', { class:'btn-row' }, button(t('updateNotes'), () => sendRequest('ui/open-link', {url:'https://github.com/ShawTim/gemini-app2api/releases/latest'}).catch(()=>{})),
        button(t('copyPackage'), async e => {
          const value = 'mcp-gemini-app@latest', target = e.currentTarget;
          try { await navigator.clipboard.writeText(value); } catch { if (!copyWithExecCommand(value)) return; }
          target.textContent = t('packageCopied');
        })));
  }
  function renderLangSwitch() {
    const active = currentLocale();
    return el(
      'div',
      { class: 'lang-switch', role: 'group', 'aria-label': t('langSwitchLabel') },
      ...LANG_OPTIONS.map(([code, shortLabel, fullName]) =>
        el('button', {
          type: 'button',
          class: 'lang-btn',
          'data-role': 'lang-toggle',
          'data-lang': code,
          'aria-pressed': active === code ? 'true' : 'false',
          title: fullName,
          onclick: () => setManualLocale(code),
        }, shortLabel),
      ),
    );
  }

  function render() {
    syncDocumentLang();
    root.textContent = '';
    const isGatewayMode = state.connectionMode === 'gateway';
    const isPending = !isGatewayMode && Boolean(state.pendingLogin && (state.pendingLogin.state === 'pending' || state.pendingLogin.state === 'finalizing'));
    activePendingFlowDomId = isPending ? (state.pendingLogin.flowId || null) : null;
    activePendingFlowHasUrl = Boolean(isPending && isTrustedGoogleAuthUrl(state.pendingLogin.authorizationUrl || ''));

    const hasKnownTier = Boolean(state.tierConfirmed && state.subscriptionTier && state.subscriptionTier !== 'unknown' && state.tierLabel);
    let pillClass;
    let pillText;
    if (isGatewayMode) {
      const gw = state.gateway || {};
      if (!gw.configured) {
        pillClass = 'muted';
        pillText = t('pillGatewayNotConfigured');
      } else if (gw.connected) {
        if (gw.quotaParsed && gw.quotaParsed.ready === false) {
          pillClass = 'warn';
          pillText = t('pillGatewayPoolNotReady');
        } else {
          pillClass = 'ok';
          pillText = t('pillGatewayConnected');
        }
      } else if (gw.error) {
        pillClass = 'warn';
        pillText = t('pillGatewayError');
      } else {
        pillClass = 'info';
        pillText = t('pillGatewayConfigured');
      }
    } else {
      pillClass = isPending ? 'info' : state.signedIn ? 'ok' : 'muted';
      pillText = isPending
        ? (state.pendingLogin.state === 'finalizing' ? t('pillFinishingSignIn') : t('pillSigningIn'))
        : state.signedIn
          ? (hasKnownTier ? state.tierLabel : t('pillSignedIn'))
          : t('pillNotSignedIn');
    }

    root.appendChild(
      el('div', { class: 'header' },
        el('div', { class: 'brand' },
          el('img', { class: 'logo', src: AVATAR_DATA_URI, alt: 'Gemini App' }),
          el('div', null,
            el('div', { class: 'title' }, 'Gemini App'),
            el('div', { class: 'subtitle' }, isGatewayMode ? t('headerSubtitleGateway') : t('headerSubtitle')),
          ),
        ),
        el('div', { class: 'header-right' },
          renderLangSwitch(),
          el('span', { class: 'pill ' + pillClass }, el('span', { class: 'dot' }), pillText),
        ),
      ),
    );

    if (state.banner) {
      root.appendChild(el('div', { class: 'banner ' + state.banner.kind, 'data-role': 'banner' }, resolveBannerText(state.banner)));
    }

    const restartCallout = renderAntigravityRestartCallout();
    if (restartCallout) root.appendChild(restartCallout);

    if (state.loading) {
      root.appendChild(
        el('div', { class: 'card' },
          el('div', { class: 'btn-row' }, el('span', { class: 'spinner' }), el('span', null, t('checkingAccountStatus'))),
        ),
      );
      reportSize();
      return;
    }

    root.appendChild(renderConnectionModeBar(state.busy || isPending || Boolean(state.features && state.features.corrupt)));
    if (!isGatewayMode && !isPending && state.signedIn) {
      for (const alertCard of renderDirectPrivacyAlerts()) {
        root.appendChild(alertCard);
      }
    }

    if (isGatewayMode) {
      root.appendChild(renderGatewayConfigCard());
      const agyCard = renderAntigravityRoutingCard();
      if (agyCard) root.appendChild(agyCard);
      const poolCard = renderGatewayPoolCard();
      if (poolCard) root.appendChild(poolCard);
      const featuresCard = renderFeaturesCard();
      if (featuresCard) root.appendChild(featuresCard);
      const workerCard = renderWorkerCard();
      if (workerCard) root.appendChild(workerCard);
    } else if (isPending) {
      const flowId = state.pendingLogin.flowId || '';
      const rawUrl = state.pendingLogin.authorizationUrl || '';
      const safeAuthUrl = isTrustedGoogleAuthUrl(rawUrl) ? rawUrl : '';
      const isFinalizing = state.pendingLogin.state === 'finalizing';
      const showCopiedLabel = !isFinalizing && Boolean(flowId) && state.copiedFlowId === flowId;
      const showManualCopy = !isFinalizing && Boolean(safeAuthUrl) && Boolean(flowId) && state.manualCopyFlowId === flowId;
      const copyBtn = el('button', {
        type: 'button',
        'data-role': 'copy-link-btn',
        disabled: !safeAuthUrl || isFinalizing,
        onclick: () => onCopySignInUrl(safeAuthUrl, flowId),
      }, showCopiedLabel ? t('copied') : t('copyLink'));

      const callbackInput = el('input', {
        type: 'text',
        placeholder: 'http://localhost:.../?state=...&code=...',
        value: state.callbackInput,
        oninput: (e) => { state.callbackInput = e.target.value; },
        onkeydown: (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onSubmitCallback();
          }
        },
      });
      const pendingDetailsOpen = Boolean(state.openDetails.pendingCallback && state.openDetails.pendingCallbackFlowId === flowId);

      root.appendChild(
        el('div', { class: 'card', 'data-role': 'pending-login-card' },
          el('div', { class: 'btn-row' },
            el('span', { class: 'spinner' }),
            el('strong', null, isFinalizing ? t('exchangingToken') : t('chooseOpenSignIn')),
          ),
          el('div', { class: 'subtitle' }, isFinalizing ? t('finalizingDesc') : t('pendingDesc')),
          el('div', { class: 'btn-row' },
            el('button', { type: 'button', class: 'primary', disabled: state.busy || !safeAuthUrl || isFinalizing, onclick: () => openExternalUrl(safeAuthUrl) }, t('openGoogleSignIn')),
            copyBtn,
            el('button', { type: 'button', disabled: state.busy, onclick: onCancelLogin }, t('cancel')),
          ),
          showManualCopy ? createManualCopyBlock(safeAuthUrl) : null,
          !isFinalizing
            ? el('details', {
                'data-role': 'pending-callback-details',
                ...(pendingDetailsOpen ? { open: true } : {}),
                ontoggle: (e) => {
                  state.openDetails.pendingCallback = Boolean(e.target && e.target.open);
                  state.openDetails.pendingCallbackFlowId = state.openDetails.pendingCallback ? flowId : null;
                  reportSize();
                },
              },
                el('summary', null, t('headlessCallbackSummary')),
                el('div', { class: 'input-row' },
                  callbackInput,
                  el('button', { type: 'button', class: 'primary sm', disabled: state.busy, onclick: onSubmitCallback }, t('submit')),
                ),
              )
            : null,
        ),
      );
    } else if (Boolean(state.features && state.features.corrupt)) {
      const featuresCard = renderFeaturesCard();
      if (featuresCard) root.appendChild(featuresCard);
      const agyCard = renderAntigravityRoutingCard();
      if (agyCard) root.appendChild(agyCard);
    } else if (!state.signedIn) {
      root.appendChild(
        el('div', { class: 'card' },
          el('div', null, t('signedOutIntro')),
          el('label', { class: 'check-row' },
            el('input', {
              type: 'checkbox',
              checked: state.acceptTerms,
              onchange: (e) => { state.acceptTerms = Boolean(e.target.checked); },
            }),
            el('span', null, t('acceptTermsCheckbox')),
          ),
          el('div', { class: 'btn-row' },
            el('button', { type: 'button', class: 'primary', disabled: state.busy, onclick: onSignIn }, state.busy ? t('startingSignIn') : t('signInWithGoogle')),
          ),
        ),
      );
      const featuresCard = renderFeaturesCard();
      if (featuresCard) root.appendChild(featuresCard);
      const workerCard = renderWorkerCard();
      if (workerCard) root.appendChild(workerCard);
      const agyCard = renderAntigravityRoutingCard();
      if (agyCard) root.appendChild(agyCard);
    } else {
      const modelsSection = state.eligibleModels.length
        ? el('details', {
            class: 'models-details',
            'data-role': 'models-details',
            ...(state.openDetails.models ? { open: true } : {}),
            ontoggle: (e) => {
              state.openDetails.models = Boolean(e.target && e.target.open);
              reportSize();
            },
          },
            el('summary', null, t('availableModelsSummary', { count: state.eligibleModels.length })),
            el('div', { class: 'chips' }, ...state.eligibleModels.map((m) => el('span', { class: 'chip' }, String(m)))),
          )
        : el('div', { class: 'subtitle' }, t('tierNotConfirmedDesc'));

      const quotaContent = state.quotaRows.length
        ? el('div', { class: 'quota-list' }, ...state.quotaRows.map(renderQuotaRow))
        : el('div', { class: 'subtitle' }, state.quotaError || t('clickRefreshQuota'));

      const confirmingLogout = snapshotMatchesCurrent(state.confirmLogoutSnapshot);
      const confirmingTerms = snapshotMatchesCurrent(state.confirmTermsSnapshot);
      const confirmingClearAll = snapshotMatchesCurrent(state.confirmClearConversationsSnapshot);

      const accountActions = state.readOnlyExternal
        ? el('div', { class: 'banner info' }, t('externalAuthBanner'))
        : el('div', { class: 'btn-row' },
            el('button', { type: 'button', class: 'danger sm', disabled: state.busy, onclick: onLogout }, confirmingLogout ? t('confirmSignOut') : t('signOut')),
            confirmingLogout
              ? el('button', { type: 'button', class: 'sm', onclick: () => { state.confirmLogoutSnapshot = null; render(); } }, t('keepSignedIn'))
              : null,
          );

      const termsRow = state.termsAccepted
        ? el('div', { class: 'terms-row', 'data-role': 'terms-status' },
            el('span', { class: 'terms-meta' },
              el('span', null, t('geminiTermsLabel')),
              el(
                'span',
                { class: 'pill ok' },
                state.termsVersion ? t('termsAcceptedVersion', { version: state.termsVersion }) : t('termsAcceptedPlain'),
              ),
            ),
          )
        : el('details', {
            class: 'terms-details',
            'data-role': 'terms-status',
            ...((confirmingTerms || state.openDetails.terms) ? { open: true } : {}),
            ontoggle: (e) => {
              state.openDetails.terms = Boolean(e.target && e.target.open);
              reportSize();
            },
          },
            el('summary', null, t('termsSummaryOptional')),
            el('div', { class: 'subtitle', style: 'margin-top:6px' }, t('termsNotConfirmedDesc')),
            el('div', { class: 'btn-row', style: 'margin-top:8px' },
              el('button', {
                type: 'button',
                class: confirmingTerms ? 'primary sm' : 'sm',
                disabled: state.busy,
                onclick: onAcceptTerms,
              }, confirmingTerms ? t('confirmAcceptTerms') : t('acceptTermsBtn')),
              confirmingTerms
                ? el('button', {
                    type: 'button',
                    class: 'sm',
                    disabled: state.busy,
                    onclick: () => { state.confirmTermsSnapshot = null; render(); },
                  }, t('cancel'))
                : null,
            ),
          );

      const identityRow = el('div', { class: 'account-identity' },
        el(
          'span',
          {
            class: state.accountEmail ? 'account-email' : 'account-email muted',
            'data-role': 'account-email',
            title: state.accountEmail || '',
          },
          state.accountEmail || t('signedInEmailUnavailable'),
        ),
        el('span', { class: 'subtitle' }, hasKnownTier ? state.tierLabel : t('unconfirmedTier')),
      );

      const hState = state.history || { checked: false, enabled: null, checkedAt: null };
      const historyPillClass = !hState.checked
        ? 'muted'
        : hState.enabled === true
          ? 'ok'
          : 'warn';
      const historyPillLabel = !hState.checked
        ? t('historyLabelNotChecked')
        : hState.enabled === true
          ? t('historyLabelOn')
          : hState.enabled === false
            ? t('historyLabelOff')
            : t('historyLabelUnknown');
      const historyDataState = !hState.checked
        ? 'unchecked'
        : hState.enabled === true
          ? 'on'
          : hState.enabled === false
            ? 'off'
            : 'unknown';
      const historyTargetEnabled = hState.checked && typeof hState.enabled === 'boolean' ? !hState.enabled : null;
      const confirmingAccountHistory =
        snapshotMatchesCurrent(state.confirmHistorySnapshot) &&
        state.confirmHistorySnapshot.source === 'account' &&
        historyTargetEnabled !== null &&
        state.confirmHistorySnapshot.enabled === historyTargetEnabled;
      const historyActionBtn = historyTargetEnabled === null
        ? el('button', {
            type: 'button',
            class: 'sm',
            'data-role': 'account-history-check-btn',
            disabled: state.busy,
            onclick: onCheckPrivacy,
          }, t('privacyRecheckBtn'))
        : el('button', {
            type: 'button',
            class: confirmingAccountHistory
              ? (historyTargetEnabled ? 'primary sm' : 'danger sm')
              : 'sm',
            'data-role': 'account-history-toggle-btn',
            disabled: state.busy,
            onclick: () => onToggleHistory(historyTargetEnabled, 'account'),
          }, confirmingAccountHistory
            ? (historyTargetEnabled ? t('historyConfirmTurnOn') : t('historyConfirmTurnOff'))
            : (historyTargetEnabled ? t('historyTurnOnBtn') : t('historyTurnOffBtn')));

      const historyRow = el('div', { 'data-role': 'account-history-block', style: 'display:flex;flex-direction:column;gap:6px' },
        el('div', { class: 'terms-row', 'data-role': 'account-history-row' },
          el('span', { class: 'terms-meta' },
            el('span', null, t('historyRowLabel')),
            el('span', { class: 'pill ' + historyPillClass, 'data-role': 'account-history-status', 'data-history-state': historyDataState }, historyPillLabel),
          ),
          el('div', { class: 'btn-row' },
            historyActionBtn,
            confirmingAccountHistory
              ? el('button', {
                  type: 'button',
                  class: 'sm',
                  'data-role': 'account-history-cancel-btn',
                  disabled: state.busy,
                  onclick: () => { state.confirmHistorySnapshot = null; render(); },
                }, t('cancel'))
              : null,
          ),
        ),
        confirmingAccountHistory
          ? el('div', { class: 'history-notice', 'data-role': 'account-history-confirm-note' },
              state.confirmHistorySnapshot.enabled ? t('historyConfirmOnDesc') : t('historyConfirmOffDesc'),
            )
          : null,
      );

      const cState = state.conversations || { checked: false, count: null, truncated: false, checkedAt: null, lastClear: null };
      const conversationsDangerSection = el('details', {
        class: 'terms-details',
        'data-role': 'conversations-danger-details',
        ...((confirmingClearAll || state.openDetails.clearConversations) ? { open: true } : {}),
        ontoggle: (e) => {
          state.openDetails.clearConversations = Boolean(e.target && e.target.open);
          reportSize();
        },
      },
        el('summary', null, t('clearConversationsSummary')),
        confirmingClearAll
          ? el('div', { class: 'history-confirm', 'data-role': 'clear-conversations-warning', style: 'margin-top:8px' }, t('clearConversationsConfirmWarning'))
          : el('div', { class: 'subtitle', style: 'margin-top:6px' }, t('clearConversationsDesc')),
        (cState.checked && typeof cState.count === 'number')
          ? el('div', { class: 'subtitle', 'data-role': 'conversations-count-status', style: 'margin-top:4px' },
              t(cState.truncated ? 'conversationsCountTruncated' : 'conversationsCountText', { count: cState.count }))
          : null,
        (cState.lastClear && typeof cState.lastClear === 'object')
          ? el('div', { class: 'subtitle', 'data-role': 'conversations-last-clear', style: 'margin-top:4px' },
              t('conversationsLastClearText', {
                deleted: cState.lastClear.deleted ?? 0,
                failed: cState.lastClear.failed ?? 0,
                remaining: cState.lastClear.remaining ?? 0,
              }))
          : null,
        el('div', { class: 'btn-row', style: 'margin-top:8px' },
          el('button', {
            type: 'button',
            class: 'sm',
            'data-role': 'count-conversations-btn',
            disabled: state.busy,
            onclick: onCountConversations,
          }, t('checkConversationsCountBtn')),
          el('button', {
            type: 'button',
            class: 'danger sm',
            'data-role': 'clear-conversations-btn',
            disabled: state.busy,
            onclick: onClearAllConversations,
          }, confirmingClearAll ? t('clearConversationsConfirmBtn') : t('clearConversationsBtn')),
          confirmingClearAll
            ? el('button', {
                type: 'button',
                class: 'sm',
                'data-role': 'clear-conversations-cancel-btn',
                disabled: state.busy,
                onclick: () => { state.confirmClearConversationsSnapshot = null; render(); },
              }, t('cancel'))
            : null,
        ),
      );

      root.appendChild(
        el('div', { class: 'card' },
          el('div', { class: 'section-head' },
            el('span', { class: 'section-title' }, t('accountSection')),
            state.readOnlyExternal ? el('span', { class: 'subtitle' }, t('externalAuthBadge')) : null,
          ),
          identityRow,
          termsRow,
          historyRow,
          conversationsDangerSection,
          accountActions,
        ),
      );

      const featuresCard = renderFeaturesCard();
      if (featuresCard) root.appendChild(featuresCard);
      const workerCard = renderWorkerCard();
      if (workerCard) root.appendChild(workerCard);
      const agyCard = renderAntigravityRoutingCard();
      if (agyCard) root.appendChild(agyCard);

      root.appendChild(
        el('div', { class: 'card' },
          el('div', { class: 'section-head' },
            el('span', { class: 'section-title' }, t('usageAndModelsSection')),
            el('button', {
              type: 'button',
              class: 'sm',
              disabled: state.busy,
              onclick: () => callTool('gemini_account_ui_action', { action: 'refresh_quota' }),
            }, state.busy ? t('refreshing') : t('refresh')),
          ),
          quotaContent,
          modelsSection,
        ),
      );
    }

    root.appendChild(runtimeUpdates());
    root.appendChild(
      el('div', { class: 'foot' }, isGatewayMode ? t('footerNoteGateway') : t('footerNote')),
    );
    reportSize();
  }

  // Register host message listener BEFORE sending ui/initialize so no notification is missed.
  window.addEventListener('message', (event) => {
    if (disposed) return;
    if (event.source !== window.parent) return;
    if (trustedHostOrigin && event.origin && event.origin !== trustedHostOrigin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    if (!trustedHostOrigin && event.origin && event.origin !== 'null') {
      trustedHostOrigin = event.origin;
    }

    if (Object.prototype.hasOwnProperty.call(msg, 'id') && !msg.method) {
      const waiter = pendingRpc.get(msg.id);
      if (!waiter) return;
      pendingRpc.delete(msg.id);
      if (msg.error) waiter.reject(new Error((msg.error && msg.error.message) || 'Host RPC error'));
      else waiter.resolve(msg.result);
      return;
    }
    if (msg.method === 'ping' && Object.prototype.hasOwnProperty.call(msg, 'id')) {
      postRpc({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'ui/resource-teardown' && Object.prototype.hasOwnProperty.call(msg, 'id')) {
      postRpc({ jsonrpc: '2.0', id: msg.id, result: {} });
      teardown();
      return;
    }
    if (msg.method === 'ui/notifications/host-context-changed') {
      applyHostContext(msg.params);
      return;
    }
    if (msg.method === 'ui/notifications/tool-input') {
      state.loading = true;
      render();
      return;
    }
    if (msg.method === 'ui/notifications/tool-result') {
      receivedInitialResult = true;
      const params = msg.params;
      if (params && params.structuredContent && typeof params.structuredContent === 'object') {
        applyStructured(params.structuredContent, ++snapshotSeq);
      } else if (params && params.isError) {
        state.loading = false;
        const rawText = params.content && params.content[0] && params.content[0].text;
        state.banner = rawText ? { kind: 'err', text: String(rawText) } : { kind: 'err', key: 'bannerOperationFailed' };
        render();
      } else {
        state.loading = false;
        render();
      }
      return;
    }
    if (msg.method === 'ui/notifications/tool-cancelled') {
      state.loading = false;
      state.busy = false;
      state.banner = { kind: 'info', key: 'bannerOperationCancelled' };
      render();
    }
  });

  window.addEventListener('pagehide', teardown);
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onViewResume);
  }
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('focus', onViewResume);
  }

  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => reportSize());
    resizeObserver.observe(document.documentElement);
  }

  render();

  sendRequest('ui/initialize', {
    appInfo: { name: 'gemini-app-account', version: '1.0.0' },
    appCapabilities: {},
    protocolVersion: PROTOCOL_VERSION,
  })
    .then((res) => {
      if (disposed) return;
      initialized = true;
      if (res && res.hostContext) applyHostContext(res.hostContext);
      sendNotification('ui/notifications/initialized', {});
      if (/*AUTO_VERSION*/false) {
        void checkRuntime(false);
        versionTimer = setInterval(() => { if (!document.hidden) void checkRuntime(false); }, 86400000);
      }
      reportSize();
      scheduleAutoRefresh();
      bootstrapTimer = setTimeout(() => {
        bootstrapTimer = null;
        if (!disposed && !receivedInitialResult) {
          callTool('gemini_account', { action: 'status', refresh_quota: true }, { silent: true }).catch((err) => {
            if (disposed) return;
            state.loading = false;
            state.banner = err && err.message ? { kind: 'err', text: String(err.message) } : { kind: 'err', key: 'bannerLoadStatusFailed' };
            render();
          });
        }
      }, 150);
    })
    .catch((err) => {
      if (disposed) return;
      state.loading = false;
      state.banner = {
        kind: 'err',
        key: 'bannerHostConnectFailed',
        params: { detail: (err && err.message) ? String(err.message) : '' },
        detailFallbackKey: 'unknownError',
      };
      render();
    });
})();
</script>
</body>
</html>
`;

export function renderAccountAppHtml({ autoCheckUpdates = false } = {}) {
  return ACCOUNT_APP_HTML.replace('/*AUTO_VERSION*/false', autoCheckUpdates === true ? 'true' : 'false');
}
