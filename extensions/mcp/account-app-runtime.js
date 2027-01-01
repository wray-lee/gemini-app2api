export function renderAccountAppRuntimeScript({ serializedI18n, avatarDataUri }) {
  return `  const PROTOCOL_VERSION = '2026-01-26';
  const I18N = ${serializedI18n};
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
  let hostTimeZone = null;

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

  function prefersReducedMotion() {
    try {
      return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch {
      return false;
    }
  }

  function isInsideRoot(node) {
    let cur = node;
    while (cur) {
      if (cur === root) return true;
      cur = cur.parentNode || null;
    }
    return false;
  }

  function captureFocusDescriptor() {
    try {
      const active = document.activeElement;
      if (!active || active === root || !isInsideRoot(active)) return null;
      const getAttr = (k) => (typeof active.getAttribute === 'function' ? active.getAttribute(k) : null);
      const id = active.id || getAttr('id') || null;
      const role = getAttr('data-role');
      const lang = getAttr('data-lang');
      const featureToggle = getAttr('data-feature-toggle');
      const mode = getAttr('data-mode');
      const selectionStart = typeof active.selectionStart === 'number' ? active.selectionStart : null;
      const selectionEnd = typeof active.selectionEnd === 'number' ? active.selectionEnd : null;
      if (!id && !role && !featureToggle) return null;
      return { id, role, lang, featureToggle, mode, selectionStart, selectionEnd };
    } catch {
      return null;
    }
  }

  function restoreFocusDescriptor(desc) {
    if (!desc) return;
    let selector = null;
    if (desc.id) selector = '[id="' + String(desc.id).replace(/"/g, '') + '"]';
    else if (desc.role && desc.lang) selector = '[data-role="' + String(desc.role).replace(/"/g, '') + '"][data-lang="' + String(desc.lang).replace(/"/g, '') + '"]';
    else if (desc.featureToggle) selector = '[data-feature-toggle="' + String(desc.featureToggle).replace(/"/g, '') + '"]';
    else if (desc.role && desc.mode) selector = '[data-role="' + String(desc.role).replace(/"/g, '') + '"][data-mode="' + String(desc.mode).replace(/"/g, '') + '"]';
    else if (desc.role) selector = '[data-role="' + String(desc.role).replace(/"/g, '') + '"]';
    if (!selector || typeof root.querySelector !== 'function') return;
    const target = root.querySelector(selector);
    if (!target || target.disabled || typeof target.focus !== 'function') return;
    try {
      target.focus();
      if (
        typeof desc.selectionStart === 'number' &&
        typeof desc.selectionEnd === 'number' &&
        typeof target.setSelectionRange === 'function'
      ) {
        target.setSelectionRange(desc.selectionStart, desc.selectionEnd);
      }
    } catch {}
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
  const AVATAR_DATA_URI = '${avatarDataUri}';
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
  const COUNTDOWN_TICK_INTERVAL_MS = 60 * 1000;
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
  let countdownTickTimer = null;
  let lastDirectQuotaSyncedAt = 0;
  let lastGatewayQuotaSyncedAt = 0;
  let copiedResetTimer = null;
  let pkgCopiedResetTimer = null;
  let agyCliCopiedTimer = null;
  let agyBridgeCopiedTimer = null;
  let resizeObserver = null;
  let activePendingFlowDomId = null;
  let activePendingFlowHasUrl = false;
  let pendingAsyncFocusDesc = null;

  let state = {
    loading: true,
    busy: false,
    busyAction: null,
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
    showGatewayApiKey: false,
    confirmClearGatewaySnapshot: null,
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
    watermark: { checked: false, enabled: null, checkedAt: null },
    conversations: { checked: false, count: null, truncated: false, checkedAt: null, lastClear: null },
    privacyCheckIncomplete: false,
    pendingLogin: null,
    features: null,
    acceptTerms: false,
    confirmTermsSnapshot: null,
    confirmHistorySnapshot: null,
    confirmWatermarkSnapshot: null,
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
    agyCliCopyFailed: false,
    agyBridgeCopied: false,
    agyBridgeCopyFailed: false,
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
        else if (k in node && k !== 'list' && k !== 'type' && k !== 'spellcheck') node[k] = v;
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
    if (Object.prototype.hasOwnProperty.call(ctx, 'timeZone')) {
      const rawTz = typeof ctx.timeZone === 'string' ? ctx.timeZone.trim() : '';
      let nextTz = null;
      if (rawTz) {
        try {
          new Intl.DateTimeFormat('en', { timeZone: rawTz });
          nextTz = rawTz;
        } catch {
          nextTz = null;
        }
      }
      if (nextTz !== hostTimeZone) {
        hostTimeZone = nextTz;
        render();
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
    state.manualCopyFlowId = null;
    state.copiedFlowId = null;
  }

  function clearGatewaySnapshotMatchesCurrent(snap) {
    return Boolean(
      snap &&
      state.connectionMode === 'gateway' &&
      state.gateway &&
      state.gateway.configured &&
      snap.gatewayUrl === (state.gateway.url || '') &&
      (!snap.serverInstanceId || !state.serverInstanceId || snap.serverInstanceId === state.serverInstanceId),
    );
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

  function clearCountdownTick() {
    if (countdownTickTimer) {
      clearTimeout(countdownTickTimer);
      countdownTickTimer = null;
    }
  }

  function refreshQuotaCountdownLabels() {
    if (disposed || !root || typeof root.querySelectorAll !== 'function') return false;
    const nodes = root.querySelectorAll('[data-role="quota-reset-time"]');
    let hasFuture = false;
    for (const node of nodes) {
      const raw = typeof node.getAttribute === 'function' ? node.getAttribute('datetime') : '';
      if (!raw) continue;
      const formatted = formatQuotaResetLabel(raw);
      if (!formatted) continue;
      node.textContent = formatted.text;
      if (formatted.future) hasFuture = true;
    }
    return hasFuture;
  }

  function scheduleCountdownTick() {
    clearCountdownTick();
    if (disposed || !initialized) return;
    if (typeof document.hidden === 'boolean' && document.hidden) return;
    if (!refreshQuotaCountdownLabels()) return;
    countdownTickTimer = setTimeout(() => {
      countdownTickTimer = null;
      if (disposed || (typeof document.hidden === 'boolean' && document.hidden)) return;
      if (refreshQuotaCountdownLabels()) scheduleCountdownTick();
    }, COUNTDOWN_TICK_INTERVAL_MS);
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
    if (state.confirmAntigravityAction || clearGatewaySnapshotMatchesCurrent(state.confirmClearGatewaySnapshot)) return false;
    if (state.connectionMode === 'gateway') {
      if (!state.gateway || !state.gateway.configured || !state.gateway.connected || state.gatewayDirty) return false;
      return true;
    }
    if (!state.signedIn) return false;
    if (
      snapshotMatchesCurrent(state.confirmLogoutSnapshot) ||
      snapshotMatchesCurrent(state.confirmTermsSnapshot) ||
      snapshotMatchesCurrent(state.confirmHistorySnapshot) ||
      snapshotMatchesCurrent(state.confirmWatermarkSnapshot) ||
      snapshotMatchesCurrent(state.confirmClearConversationsSnapshot)
    ) return false;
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
    if (typeof document.hidden === 'boolean' && document.hidden) {
      clearCountdownTick();
      return;
    }
    scheduleCountdownTick();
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
    clearCountdownTick();
    clearCopiedResetTimer();
    if (pkgCopiedResetTimer) {
      clearTimeout(pkgCopiedResetTimer);
      pkgCopiedResetTimer = null;
    }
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
  }`;
}
