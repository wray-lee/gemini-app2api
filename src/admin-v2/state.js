'use strict';

import { bindLangState, L, t } from './i18n.js';

const $ = id => document.getElementById(id);
const STATIC_DEMO =
  /(?:^|\.)github\.io$/i.test(location.hostname || '') ||
  Boolean(document.querySelector?.('meta[name="gemini-admin-static-demo"][content="1"]'));
const DEMO = STATIC_DEMO || new URLSearchParams(location.search).get('demo') === '1';
const pref = key => { try { return localStorage.getItem(key); } catch { return null; } };
const savePref = (key, value) => { try { localStorage.setItem(key, value); } catch { /* Storage is optional. */ } };
const savedLang = pref('gemini_lang') || '';

const createRequestFilters = (size = 10) => ({ query: '', status: '', model: '', account: '', endpoint: '', prefixCache: '', sort: 'newest', page: 1, size });

const S = {
  lang: savedLang === 'zh-CN' ? 'zh-CN' : /^(zh|zh-HK)$/.test(savedLang) ? 'zh-HK' : 'en',
  theme: pref('gemini_theme') === 'light' ? 'light' : 'dark',
  authenticated: false, authRequired: true, checkingSession: !DEMO, csrf: '', epoch: 0, routeEpoch: 0, overview: null, accounts: null, keys: null, keyAccounts: null,
  demoScenario: 'sample', demoFault: false,
  settings: null, draft: null, diagnostics: null, diagnosticsAt: null, diagnosticsBusy: false, lastLoaded: null, error: '', loading: false,
  route: 'accounts', auto: pref('gemini_quota_auto') !== 'false', timer: null, nextAuto: 0, bulkJob: null, bulkBusy: false, bulkError: '', bulkPoll: null, accountQuery: '', accountStatus: '', accountAttention: false, sessionQuery: '',
  filters: createRequestFilters(),
  clientModel: '', testModel: '', snippet: 'curl', prompt: '', output: '', testBusy: false, testError: '', testResult: null,
  settingsBusy: false, settingsError: '', settingsSaved: false, loginError: '',
  configCopied: false, lastInspectedRequestId: '', accountNotice: '', loginAcceptTerms: false,
  enterRoute: true, pendingRouteFocus: false, deepLink: {}, diagnosticsOpen: false, capabilitiesOpen: false, folds: {}, accountCategory: '',
  accountQuickFilter: '', accountPlan: '', accountGroupByPlan: pref('gemini_account_group_plan') !== 'false', accountSort: ['priority_desc', 'usage_asc', 'usage_desc', 'name'].includes(pref('gemini_account_sort')) ? pref('gemini_account_sort') : 'default', selectedAccountId: '', pendingAccountLookup: '', preset: 'codex', drawerReturnFocus: null,
  prefixCache: null, prefixCacheBusy: false, prefixCacheError: '',
  starPromptDismissed: pref('gemini_star_prompt_dismissed') === '1',
};
bindLangState(S);

const GITHUB_REPO_URL = 'https://github.com/ShawTim/gemini-app2api';
const GEMINI_ACTIVITY_URL = 'https://myactivity.google.com/product/gemini';
const updates = { auto: pref('gemini_check_updates') === 'true', busy: false, result: null, next: 0 };
const revealedKeys = new Map();
const D = { generation: 0, busy: false, returnFocus: null, cleanup: null };
const OAuth = { attempt: null };
const TELEMETRY_ERROR_CATEGORIES = ['quota', 'auth', 'precondition', 'transient', 'soft_error', 'protocol', 'other'];
const editableSettings = ['timeoutMs', 'maxConcurrent', 'maxRequestImages', 'queueWaitMs', 'queueMaxPending', 'downgradeBackoffRetries', 'defaultReasoningEffort', 'maxRecoveryRetries', 'chatStreamThoughts', 'streamToolCalls', 'quotaFailoverEnabled', 'emptyResponseFailoverEnabled', 'automaticRecoveryEnabled', 'prefixCacheEnabled', 'autoDeleteConversations', 'continuation', 'allowRemoteImages', 'mcpEnabled', 'nativeYoutubeEnabled', 'sessionTtlMs', 'maxSessions', 'outboundUserAgent'];

// Acyclic callback registry populated by higher-level modules at module load time.
const hooks = {
  demoApi: null,
  syncDemoPrivacy: () => {},
  render: () => {},
  updateContent: () => {},
  refresh: () => Promise.resolve(),
  goto: () => {},
  expireSession: () => {},
  addAccount: () => {},
  signInControls: () => null,
  createKey: () => {},
  editKey: () => {},
  revokeKey: () => {},
  scheduleRefresh: () => {},
  maybeAutoRefresh: () => {},
  renderAccountDrawer: () => {},
  accountModelChips: () => null,
  poolPulseGrid: () => null,
  reconcileAccountList: () => {},
  openAccountDrawer: () => {},
  toggleAccount: () => {},
  isQuotaRefreshError: () => false,
  bottomDeck: () => null,
};

const paths = {
  overview: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  accounts: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M16 3a4 4 0 0 1 0 8M22 21v-2a4 4 0 0 0-3-3.87M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
  sessions: 'M3 12h4l3-8 4 16 3-8h4', requests: 'M5 3h14v18H5zM9 7h6M9 12h6M9 17h4',
  models: 'm12 3 9 5-9 5-9-5 9-5zM3 12l9 5 9-5M3 16l9 5 9-5',
  'prefix-cache': 'M12 2 2 7l10 5 10-5-10-5zM2 12l10 5 10-5M2 17l10 5 10-5',
  playground: 'm8 5 11 7-11 7V5z',
  keys: 'M15 7a5 5 0 1 1-4 8L4 22H1v-3l7-7a5 5 0 0 1 7-5zM16 8h.01',
  settings: 'M4 7h16M4 17h16M8 4v6M16 14v6',
  refresh: 'M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 12-2l2 3M4 16l2 3a7 7 0 0 0 12-2',
  plus: 'M12 5v14M5 12h14', arrow: 'M5 12h14M13 6l6 6-6 6',
  sun: 'M12 8a4 4 0 1 1 0 8 4 4 0 0 1 0-8M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  moon: 'M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10', lock: 'M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3',
  logout: 'M9 4H4v16h5M10 12h11M17 8l4 4-4 4', check: 'm5 12 4 4L19 6',
  clock: 'M12 8v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0', download: 'M12 3v12m-5-5 5 5 5-5M4 17v4h16v-4',
  copy: 'M9 9h12v12H9zM15 9V3H3v12h6', warning: 'm12 3 10 18H2L12 3zM12 9v4m0 4h.01',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  eyeOff: 'M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.1A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a16.8 16.8 0 0 1-3.2 4.3M6.2 6.2C3.7 8 2 12 2 12s3.5 7 10 7a10.6 10.6 0 0 0 4.6-1',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-3.5-3.5',
  shield: 'M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z',
  star: 'M12 2.75l2.86 5.79 6.39.93-4.62 4.5 1.09 6.36L12 17.33l-5.72 3 1.09-6.36-4.62-4.5 6.39-.93L12 2.75z',
  github: 'M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.4 5.4 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4M9 18c-4.51 2-5-2-7-2',
  close: 'M18 6 6 18M6 6l12 12',
};

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (['value', 'checked', 'disabled', 'hidden'].includes(key)) node[key] = value;
    else if (key === 'class') node.className = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child !== false && child !== null && child !== undefined) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}
function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, String(v)));
  children.forEach(child => node.append(child)); return node;
}
function icon(name) { return svg('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true }, svg('path', { d: paths[name] || paths.overview })); }
const btn = (text, action, attrs = {}) => el('button', { type: 'button', onClick: action, ...attrs }, text);
const link = (route, text, attrs = {}) => el('a', { href: `#${route}`, ...attrs }, text);
const badge = (text, tone = '', dot = false, attrs = {}) => el('span', { class: `badge ${tone}`, ...attrs }, dot && el('span', { class: 'dot', 'aria-hidden': true }), text);
const notice = (text, tone = '', attrs = {}) => el('div', { class: `notice ${tone}`, ...attrs }, text);
const mono = text => el('span', { class: 'mono' }, text ?? '—');
const finite = value => typeof value === 'number' && Number.isFinite(value);
const num = value => finite(value) ? new Intl.NumberFormat(S.lang, { maximumFractionDigits: 1 }).format(value) : '—';
function date(value, timeOnly = false) { if (!value) return '—'; const d = new Date(value); return Number.isNaN(+d) ? '—' : new Intl.DateTimeFormat(S.lang, timeOnly ? { hour: '2-digit', minute: '2-digit', second: '2-digit' } : { dateStyle: 'medium', timeStyle: 'short' }).format(d); }
const duration = ms => finite(ms) ? `${num(ms)} ms` : '—';
function empty(title = t('empty'), description = L('New activity will appear here after the gateway reports it.', '閘道回報新活動後，紀錄會在這裡顯示。')) { return el('div', { class: 'empty' }, icon('requests'), el('strong', {}, title), el('p', {}, description)); }
function table(headers, rows, caption) {
  if (!rows.length) return empty();
  return el('div', { class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': caption }, el('table', {}, el('caption', { class: 'sr-only' }, caption), el('thead', {}, el('tr', {}, headers.map(h => el('th', { scope: 'col' }, h)))), el('tbody', {}, rows.map(row => el('tr', {}, row.map((cell, index) => el('td', { 'data-label': String(headers[index] ?? '') }, cell)))))));
}
function panel(title, sub, bodyNode, action = null, attrs = {}) { return el('section', { class: 'panel', ...attrs }, el('header', { class: 'panel-head' }, el('div', {}, el('h2', {}, title), sub && el('p', {}, sub)), action), bodyNode); }
const body = (...nodes) => el('div', { class: 'panel-body' }, nodes);
const definition = pairs => el('dl', { class: 'definition' }, pairs.map(([key, value]) => [el('dt', {}, key), el('dd', {}, value ?? '—')]));
function select(id, options, value, action) {
  const node = el('select', { id, onChange: event => action(event.target.value) }, options.map(([v, label]) => el('option', { value: v }, label)));
  node.value = String(value ?? ''); return node;
}
function fold(id, title, content, initiallyOpen = false, attrs = {}) {
  const existing = $(id), open = existing ? existing.open : S.folds[id] ?? initiallyOpen;
  return el('details', { id, ...attrs, open, onToggle: event => { if (event.currentTarget.isConnected) S.folds[id] = event.currentTarget.open; } }, el('summary', { id: `${id}-toggle`, onClick: event => { S.folds[id] = !event.currentTarget.parentElement.open; } }, title), content);
}
function navLink(route) { return link(route, [icon(route), el('span', {}, t(route))], { 'data-route': route, 'aria-current': S.route === route ? 'page' : null }); }
function metric(label, value, note, symbol, unit = '') { return el('article', { class: 'metric' }, el('div', { class: 'metric-label' }, label, icon(symbol)), el('div', { class: 'metric-value' }, value, unit && el('span', { class: 'unit' }, unit)), el('div', { class: 'metric-note' }, note)); }
function latencyChart(requests, compact = false) {
  const sample = requests.filter(r => finite(r.durationMs) && r.durationMs >= 0).slice(0, compact ? 18 : 48).reverse();
  if (!sample.length) return compact ? mono('—') : empty(L('No measured requests', '暫無請求耗時資料'), L('The chart uses only measured durations in the returned sample.', '圖表只使用已回傳樣本中實際量度的耗時。'));
  const width = compact ? 76 : 640, height = compact ? 24 : 180, top = compact ? 2 : 16, bottom = compact ? 2 : 12;
  const max = Math.max(1, ...sample.map(r => r.durationMs));
  const chart = svg('svg', { viewBox: `0 0 ${width} ${height}`, class: compact ? 'spark' : 'chart', preserveAspectRatio: 'none', role: 'img', 'aria-label': L(`Recent measured request durations, maximum ${max} milliseconds`, `近期請求耗時，最高 ${max} 毫秒`) });
  chart.append(svg('title', {}, document.createTextNode(L(`${sample.length} measured requests · maximum ${max} ms`, `${sample.length} 筆已量度請求 · 最高 ${max} 毫秒`))));
  if (!compact) for (let i = 0; i < 4; i++) chart.append(svg('line', { x1: 0, y1: top + i * (height - top - bottom) / 3, x2: width, y2: top + i * (height - top - bottom) / 3, stroke: 'var(--border)', 'stroke-dasharray': '3 5', 'stroke-width': 1 }));
  const step = width / sample.length;
  sample.forEach((r, index) => { const h = Math.max(2, r.durationMs / max * (height - top - bottom)); chart.append(svg('rect', { x: index * step + step * .18, y: height - bottom - h, width: Math.max(1, step * .64), height: h, rx: compact ? 1 : 2, fill: Number(r.status) >= 400 ? 'var(--rose)' : 'var(--violet)', opacity: compact ? .8 : .85 })); });
  return compact ? chart : el('div', { class: 'chart-wrap' }, chart, el('div', { class: 'chart-axis' }, el('span', {}, date(sample[0].at, true)), el('span', {}, L('Each bar = one request', '每條柱代表一筆請求')), el('span', {}, date(sample.at(-1).at, true))), el('p', { class: 'chart-note' }, L(`Latest ${sample.length} measured requests · relative height · max ${num(max)} ms. Not a full historical timeseries.`, `最近 ${sample.length} 筆已量度請求 · 相對高度 · 最高 ${num(max)} 毫秒，並非完整歷史時間序列。`)));
}

function relativeTime(value) {
  if (!value) return '—';
  const diff = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 1000));
  if (!Number.isFinite(diff)) return '—';
  if (diff < 60) return L(`${diff}s ago`, `${diff} 秒前`);
  if (diff < 3600) return L(`${Math.floor(diff / 60)}m ago`, `${Math.floor(diff / 60)} 分鐘前`);
  if (diff < 86400) return L(`${Math.floor(diff / 3600)}h ago`, `${Math.floor(diff / 3600)} 小時前`);
  return L(`${Math.floor(diff / 86400)}d ago`, `${Math.floor(diff / 86400)} 天前`);
}
function formatResetCountdown(value, nowMs = Date.now()) {
  if (!value) return '';
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(ms)) return '';
  const diffMs = ms - nowMs;
  if (diffMs <= 0) return L('reset time passed', '已過重置時間', '已过重置时间');
  if (diffMs < 60_000) return L('resetting soon', '即將重置', '即将重置');
  const totalMins = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const minutes = totalMins % 60;
  const parts = days >= 1
    ? (hours > 0 ? { days, hours } : { days })
    : hours >= 1
      ? (minutes > 0 ? { hours, minutes } : { hours })
      : { minutes };
  let span = '';
  if (typeof Intl?.DurationFormat === 'function') {
    try {
      span = new Intl.DurationFormat(S.lang, { style: 'narrow' }).format(parts);
    } catch {}
  }
  if (!span) {
    span = days >= 1
      ? (hours > 0 ? L(`${days}d ${hours}h`, `${days} 天 ${hours} 小時`, `${days} 天 ${hours} 小时`) : L(`${days}d`, `${days} 天`, `${days} 天`))
      : hours >= 1
        ? (minutes > 0 ? L(`${hours}h ${minutes}m`, `${hours} 小時 ${minutes} 分`, `${hours} 小时 ${minutes} 分`) : L(`${hours}h`, `${hours} 小時`, `${hours} 小时`))
        : L(`${minutes}m`, `${minutes} 分鐘`, `${minutes} 分钟`);
  }
  return L(`in ${span}`, `${span}後`, `${span}后`);
}
function formatBytes(bytes) {
  if (!finite(bytes) || bytes < 0) return '—';
  if (bytes === 0) return '0 B';
  if (bytes < 1024) return `${num(bytes)} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) { value /= 1024; idx++; }
  return `${num(Math.round(value * 10) / 10)} ${units[idx]}`;
}
function readableMilliseconds(value) {
  if (!finite(value) || !Number.isInteger(value) || value < 0) return L('Enter whole milliseconds.', '請輸入整數毫秒。');
  const round2 = n => String(Math.round(n * 100) / 100);
  const sec = value / 1000;
  const parts = [`${value} ms`, `${Number.isInteger(sec) || sec < 10 ? sec : round2(sec)} s`, `${round2(value / 60000)} min`];
  if (value >= 3600000) parts.push(`${round2(value / 3600000)} h`);
  return parts.join(' = ');
}

function telemetryErrorLabel(category) {
  return ({
    quota: L('Quota', '配額'),
    auth: L('Auth', '驗證'),
    precondition: L('Precondition', '前置條件'),
    transient: L('Transient', '暫時性'),
    soft_error: L('Soft error', '軟錯誤'),
    protocol: L('Protocol', '協議'),
    other: L('Other', '其他'),
  })[category] || category;
}
function telemetryErrorChips(stats = {}) {
  const ec = stats.errorCounts || {};
  const nonzero = TELEMETRY_ERROR_CATEGORIES.filter(cat => (ec[cat] || 0) > 0);
  if (!nonzero.length) {
    return el('div', { class: 'telemetry-errors' },
      el('span', { class: 'telemetry-error-none' }, L('0 recorded errors', '0 個錯誤紀錄')));
  }
  return el('div', { class: 'telemetry-errors', 'aria-label': L('Error breakdown', '錯誤分類統計') },
    nonzero.map(cat => el('span', { class: `telemetry-error-chip ${cat === 'quota' || cat === 'soft_error' ? 'warn' : cat === 'auth' || cat === 'protocol' ? 'err' : ''}`.trim(), 'data-error-category': cat },
      el('span', {}, telemetryErrorLabel(cat)),
      el('strong', { class: 'number' }, num(ec[cat])))));
}

function brandMark() {
  return el('span', { class: 'brand-mark', 'aria-hidden': true },
    el('img', { src: './logo.png', alt: '', width: 24, height: 24 }));
}
function versionTag() {
  const raw = String(S.overview?.version || '').trim();
  if (!raw) return '';
  if (raw === 'demo') return 'demo';
  return raw.startsWith('v') ? raw : `v${raw}`;
}
function brand(showVersion = false) { const v = showVersion ? versionTag() : ''; return el('div', { class: 'brand' }, brandMark(), el('div', {}, el('strong', {}, 'Gemini App2API'), el('small', {}, L('Operations console', '營運管理台'))), v && el('span', { class: 'version-pill' }, v)); }

function gatewayOrigin(fallback = 'http://127.0.0.1:18989') {
  if (STATIC_DEMO) return 'http://127.0.0.1:18989';
  return location.protocol === 'file:' ? fallback : location.origin;
}
function gatewayBaseUrl() { return `${gatewayOrigin('http://127.0.0.1:18989')}/v1`; }
function gatewayMcpUrl() { return `${gatewayOrigin('http://127.0.0.1:18989')}/mcp`; }
function mcpEndpointEnabled() { return (S.settings?.mcpEnabled ?? S.overview?.settings?.mcpEnabled) !== false; }

const accountName = id => (S.accounts || S.overview?.accounts || []).find(a => a.id === id)?.label || id || '—';
const accountDisplayName = a => a.label || a.id || L('Unnamed account', '未命名帳戶');
const accountPriorityValue = a => Number.isSafeInteger(a?.priority) ? a.priority : 0;
function accountCoolingDown(a) {
  if (!a || a.enabled === false) return false;
  if (a.status === 'cooldown') return true;
  const until = typeof a.cooldownUntil === 'number' ? a.cooldownUntil : a.cooldownUntil ? Date.parse(a.cooldownUntil) : NaN;
  return Number.isFinite(until) && until > Date.now();
}
const accountAuthBroken = a => ['login_required', 'auth_error'].includes(a?.authenticationStatus) || ['login_required', 'auth_error'].includes(a?.status);
const accountNeedsSignIn = a => Boolean(a?.enabled) && accountAuthBroken(a);
const accountAtCapacity = a => Boolean(a?.enabled) && a.routingAllowed !== false && a.status === 'ready' && !accountCoolingDown(a) && !accountNeedsSignIn(a) && finite(a.inFlight) && a.inFlight >= 2;
const accountRoutingEligible = a => a?.routingEligible === true ? !accountCoolingDown(a) : (a?.routingEligible === undefined && a.routingAllowed !== false && Boolean(a?.enabled) && a.status === 'ready' && !accountCoolingDown(a) && !accountNeedsSignIn(a) && (!finite(a.inFlight) || a.inFlight < 2));
function accountRoutingLabel(a) {
  if (!a) return t('unknown');
  if (a.routingAllowed === false) return L('Excluded by routing policy (not used for requests)', '被路由政策排除（不會用於請求）');
  if (!a.enabled) return L('Disabled locally', '本機已停用');
  if (accountCoolingDown(a)) return L('Paused (cooldown)', '暫停（冷卻中）');
  if (accountNeedsSignIn(a)) return L('Unavailable until signed in', '需登入後方可使用');
  if (accountRoutingEligible(a)) return L('Eligible for requests', '可用於請求');
  if (accountAtCapacity(a)) return L('Busy (at per-account in-flight limit)', '忙碌中（已達單一帳戶並行上限）');
  if (a.routingEligible === false) return L('Not currently eligible for new requests', '目前未能接收新請求');
  return t('unknown');
}
const accountStatus = a => {
  if (!a.enabled) return badge(t('disabled'));
  const status = a.status === 'ready' && accountCoolingDown(a) ? 'cooldown' : (a.status || 'unknown');
  return badge(t(status), ({ ready: 'teal', cooldown: 'amber', login_required: 'amber', auth_error: 'rose' })[status] || '', true);
};
function accountIdentity(a) { return el('div', { class: 'account-name' }, el('span', { class: 'avatar', 'aria-hidden': true }, (a.label || a.id || '?').slice(0, 2).toUpperCase()), el('div', {}, el('strong', {}, a.label || a.id), el('span', { class: 'subline mono' }, a.id))); }
function quotaRefreshBlockReason(a) {
  if (!a.enabled) return L('Enable this account to refresh.', '啟用此帳戶後先可更新。');
  if (a.authenticationStatus === 'login_required' || a.status === 'login_required') return L('Sign in again to refresh.', '重新登入後先可更新。');
  if (a.authenticationStatus === 'auth_error' || a.status === 'auth_error') return L('Reconnect this account to refresh.', '重新連接此帳戶後先可更新。');
  return '';
}

const GEMINI_MODEL_PATH_RE = /^\/v1beta\/models\/[^/:?#]+(?::(generateContent|streamGenerateContent|countTokens))?$/;
function normalizeKnownRequestPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const clean = rawPath.split(/[?#]/, 1)[0];
  const match = GEMINI_MODEL_PATH_RE.exec(clean);
  if (!match) return clean;
  return match[1] ? `/v1beta/models:${match[1]}` : '/v1beta/models';
}
const NORMAL_REQUEST_PATHS = ['/v1/chat/completions', '/v1/responses', '/v1/messages', '/v1beta/models:generateContent', '/v1beta/models:streamGenerateContent', '/v1/images/generations', '/v1/music/generations', '/v1/videos/generations', '/mcp'];
const KNOWN_REQUEST_PATHS = ['/v1/models', '/v1beta/models', ...NORMAL_REQUEST_PATHS, '/v1/messages/count_tokens', '/v1beta/models:countTokens'];
const isNormalRequest = r => NORMAL_REQUEST_PATHS.includes(normalizeKnownRequestPath(r?.path));
function modelEvidence(accounts = []) {
  const result = { verified: 0, rejected: 0, unverified: 0, latestVerifiedAt: null };
  let latest = 0;
  for (const account of accounts) for (const state of Object.values(account.modelStates || {})) {
    if (state.state === 'verified') {
      result.verified++;
      const checked = typeof state.checkedAt === 'number' ? state.checkedAt : Date.parse(state.checkedAt);
      if (Number.isFinite(checked) && checked > latest) { latest = checked; result.latestVerifiedAt = state.checkedAt; }
    } else if (['rejected', 'blocked'].includes(state.state)) result.rejected++;
    else if (state.state === 'unverified') result.unverified++;
  }
  return result;
}
function modelEvidenceLabel(evidence, compact = false) {
  if (evidence.verified) return L(`Prior model success · ${evidence.verified}`, `曾成功驗證模型 · ${evidence.verified}`);
  if (evidence.rejected) return L(`No verified success · ${evidence.rejected} previous upstream rejections`, `未有成功驗證 · ${evidence.rejected} 個過往上游拒絕紀錄`);
  return compact ? L('No successful model evidence', '未有成功模型驗證') : L('No successful model response observed', '未觀察到成功模型回應');
}
function localRoutingState() {
  const ready = typeof S.overview?.ready === 'boolean' ? S.overview.ready : null, availability = S.overview?.availability;
  return { ready, label: ready === null ? L('Local routing not supplied', '未提供本機路由狀態') : ready ? L('Local routing available', '本機路由可接受請求') : L('Local routing unavailable', '本機路由暫不可接受請求'), detail: availability ? L(`${num(availability.eligibleAccounts)} eligible · ${availability.defaultModel || 'default model'}`, `${num(availability.eligibleAccounts)} 個符合資格 · ${availability.defaultModel || '預設模型'}`) : L('Recorded local state; not a live Google check', '已記錄的本機狀態，並非即時 Google 檢查') };
}

const descriptions = {
  overview: () => L('Status and recent activity.', '服務狀態與最近活動。'),
  accounts: () => L('Check plans, usage and chat history across your accounts.', '查看各帳戶的訂閱、用量和對話記錄設定。', '查看各账户的订阅、用量和对话历史记录设置。'),
  sessions: () => L('Follow sticky account assignments and recorded routing changes.', '追蹤固定帳戶分配及已記錄的路由變更。'),
  requests: () => L('Inspect recent outcomes. Request metadata only; never prompts or replies.', '檢視近期結果。僅顯示請求中繼資料，不含提示詞或回覆。'),
  models: () => L('Connect via OpenAI (/v1), Anthropic (/v1/messages), Google Gemini (/v1beta), or MCP (/mcp).', '透過 OpenAI（/v1）、Anthropic（/v1/messages）、Google Gemini（/v1beta）或 MCP（/mcp）連接應用程式。', '通过 OpenAI（/v1）、Anthropic（/v1/messages）、Google Gemini（/v1beta）或 MCP（/mcp）连接应用。'),
  playground: () => L('Send a message and check the response.', '發送訊息，檢查模型回應。'),
  keys: () => L('Credentials for API clients, separate from your admin session.', '供 API 客戶端使用的憑證，與管理員登入階段分開。'),
  'prefix-cache': () => L('Inspect live in-memory continuation handles per account and clear RAM entries manually.', '檢視各帳戶即時記憶體續接游標，並手動清理記憶體項目。', '查看各账户实时内存续接游标，并手动清理内存条目。'),
  settings: () => L('Bound resource usage and inspect privacy-conscious diagnostics.', '限制資源用量，檢視注重私隱的診斷資料。'),
};
function routeHash(route, params = {}) { const query = new URLSearchParams(); for (const [key, value] of Object.entries(params)) if (typeof value === 'string' && value) query.set(key, value.slice(0, 180)); return `#${route}${query.size ? `?${query}` : ''}`; }
function readRouteHash() { const [name, query = ''] = location.hash.slice(1).split('?'); return { route: Object.hasOwn(descriptions, name) ? name : 'accounts', params: new URLSearchParams(query) }; }

function toast(message) {
  const dialog = $('action-dialog');
  const mainToast = $('toast');
  if (dialog?.open) {
    clearTimeout(toast.dialogTimer);
    let target = $('dialog-toast');
    if (!target || !dialog.contains(target)) {
      target = el('div', { id: 'dialog-toast', class: 'dialog-toast', role: 'status', 'aria-live': 'polite', hidden: true });
      dialog.append(target);
    }
    target.textContent = message;
    target.hidden = false;
    toast.dialogTimer = setTimeout(() => { target.hidden = true; }, 5000);
    return;
  }
  if (!mainToast) return;
  clearTimeout(toast.timer);
  mainToast.textContent = message;
  mainToast.hidden = false;
  toast.timer = setTimeout(() => { mainToast.hidden = true; }, 5000);
}
async function copy(value, message = t('copied')) { try { await navigator.clipboard.writeText(value); toast(message); return true; } catch { toast(t('copyFailed')); return false; } }
function download(name, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob); const a = el('a', { href: url, download: `admin-${DEMO ? 'demo-' : ''}${name}.json` });
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(L('JSON exported locally. No secrets or model content included.', '已在本機匯出 JSON，不包含秘密或模型內容。'));
}

function captureFocus() {
  const node = document.activeElement;
  const drawer = $('account-drawer'), inDrawer = Boolean(drawer?.contains(node));
  if (!$('app')?.contains(node) && !inDrawer) return null;
  const inAccountsResults = !inDrawer && Boolean($('accounts-results')?.contains(node));
  const accountId = node.dataset?.id || node.dataset?.accountCard || node.closest?.('[data-account-card]')?.dataset?.accountCard || '';
  const selector = node.id ? `#${CSS.escape(node.id)}` : node.dataset?.action && node.dataset?.id ? `[data-action="${CSS.escape(node.dataset.action)}"][data-id="${CSS.escape(node.dataset.id)}"]${node.dataset.model ? `[data-model="${CSS.escape(node.dataset.model)}"]` : ''}` : node.dataset?.snippet ? `[data-snippet="${CSS.escape(node.dataset.snippet)}"]` : node.dataset?.requestId ? `[data-request-id="${CSS.escape(node.dataset.requestId)}"]` : node.dataset?.route ? `[data-route="${CSS.escape(node.dataset.route)}"]` : null;
  return (selector || inAccountsResults) ? { selector, inDrawer, inAccountsResults, accountId, action: node.dataset?.action || '', start: node.selectionStart, end: node.selectionEnd } : null;
}
function ensureVisibleInDrawer(target) {
  const drawerBody = $('drawer-body');
  if (!drawerBody || !target || typeof drawerBody.contains !== 'function' || !drawerBody.contains(target) || typeof drawerBody.getBoundingClientRect !== 'function' || typeof target.getBoundingClientRect !== 'function') return;
  const bodyRect = drawerBody.getBoundingClientRect(), targetRect = target.getBoundingClientRect();
  if (!bodyRect.height || !targetRect.height) return;
  const pad = 12;
  if (targetRect.top < bodyRect.top + pad) {
    drawerBody.scrollTop -= (bodyRect.top + pad) - targetRect.top;
  } else if (targetRect.bottom > bodyRect.bottom - pad) {
    drawerBody.scrollTop += targetRect.bottom - (bodyRect.bottom - pad);
  }
}
function restoreFocus(saved) {
  if (!saved || !saved.selector || $('action-dialog').open) return;
  const drawer = $('account-drawer');
  const candidates = [...document.querySelectorAll(saved.selector)].filter(node => saved.inDrawer ? Boolean(drawer?.contains(node)) : !drawer?.contains(node));
  const target = candidates.find(node => node.getClientRects().length);
  if (!target || target.disabled) return;
  target.focus({ preventScroll: true });
  if (saved.inDrawer) ensureVisibleInDrawer(target);
  if (typeof saved.start === 'number' && typeof target.setSelectionRange === 'function') try { target.setSelectionRange(saved.start, saved.end); } catch { /* Number inputs do not support text selection. */ }
}
function restoreDisplacedAccountFocus(saved) {
  if (!saved?.inAccountsResults || saved.inDrawer || S.route !== 'accounts' || S.selectedAccountId || $('action-dialog')?.open) return;
  if (document.activeElement && document.activeElement !== document.body && document.activeElement.isConnected) return;
  const visible = node => Boolean(node && !node.disabled && node.getClientRects().length);
  const card = saved.accountId ? document.querySelector(`[data-account-card="${CSS.escape(saved.accountId)}"]`) : null;
  if (card) {
    const cardTarget = card.querySelector('[data-action="open-drawer"]:not([disabled])') || card.querySelector('[data-action="open-drawer-title"]:not([disabled])');
    if (visible(cardTarget)) cardTarget.focus({ preventScroll: true });
    return;
  }
  const candidates = [
    saved.action && document.querySelector(`#accounts-results [data-action="${CSS.escape(saved.action)}"]:not([disabled])`),
    document.querySelector('#accounts-results [data-action="open-drawer"]:not([disabled])'),
    S.accountCategory && $('clear-account-category'),
    S.accountStatus && $('account-status'),
    S.accountQuery && $('account-search'),
    document.querySelector('#account-quick-filters .filter-pill[aria-pressed="true"]'),
    $('account-search'),
    $('page-title'),
    $('main'),
  ];
  candidates.find(visible)?.focus({ preventScroll: true });
}
function keepDrawerFocus(saved) {
  if (!saved?.inDrawer || !S.selectedAccountId || $('action-dialog')?.open) return;
  const drawer = $('account-drawer');
  if (drawer && !drawer.hidden && !drawer.contains(document.activeElement)) {
    drawer.focus({ preventScroll: true });
  }
}
function setBackgroundInert(inert) {
  for (const id of ['app', 'skip-link']) {
    const node = $(id);
    if (node) node.inert = Boolean(inert);
  }
}

function safeError(error) {
  const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'REQUEST_FAILED';
  const messages = {
    OAUTH_PROFILE_REQUIRED: L('An OAuth client profile must be configured on the server before adding an account.', '新增帳戶前，必須在伺服器設定 OAuth 用戶端設定檔。'),
    ADMIN_LOGIN_REQUIRED: L('Your session has expired. Sign in again.', '登入階段已過期，請重新登入。'),
    UNAUTHORIZED: L('Your session has expired. Sign in again.', '登入階段已過期，請重新登入。'),
    INVALID_ADMIN_LOGIN: L('The password was not accepted. Please try again.', '密碼不正確，請重試。'),
    INVALID_PASSWORD: L('The password was not accepted. Please try again.', '密碼不正確，請重試。'),
    NETWORK_ERROR: L('Cannot reach the admin API. Check the gateway connection and retry.', '無法連接管理 API，請檢查閘道連線並重試。'),
    INVALID_RESPONSE: L('The server returned an unexpected response. No success was assumed.', '伺服器回傳非預期的回應，未有當作成功。'),
    KEY_SECRET_UNAVAILABLE: L('This key was created in an earlier version that stored only a hash. Create a new key to enable copying.', '此金鑰由只儲存雜湊值的舊版建立。請建立新金鑰以支援隨時複製。'),
    KEY_NOT_FOUND: L('This API key is no longer active.', '此 API 金鑰已失效或已被撤銷。'),
    UNKNOWN_ACCOUNT_IDS: L('One or more selected accounts no longer exist. Untick unknown accounts, or close this and refresh the list.', '部分所選帳戶已不存在。請取消勾選未知帳戶，或關閉此視窗並重新整理清單。', '部分所选账户已不存在。请取消勾选未知账户，或关闭此窗口并刷新列表。'),
    INVALID_ROUTING_ACCOUNT_IDS: L('The account selection was not valid. Nothing was changed.', '帳戶選擇無效，未作任何變更。', '账户选择无效，未作任何更改。'),
    INVALID_ACCOUNT_PRIORITY: L('Routing priority must be a whole number from -100 to 100.', '路由優先級必須為 -100 至 100 的整數。', '路由优先级必须为 -100 至 100 的整数。'),
    INVALID_KEY_UPDATE: L('There was nothing to change on this API key.', '此 API 金鑰沒有可更新的內容。', '此 API 密钥没有可更新的内容。'),
    MCP_DISABLED: L('The MCP endpoint (POST /mcp) is disabled in Settings.', 'MCP 端點（POST /mcp）已在設定中停用。'),
    NATIVE_YOUTUBE_DISABLED: L('Native YouTube analysis (native_youtube) is disabled in Settings.', '原生 YouTube 影片分析（native_youtube）已在設定中停用。'),
    LIVE_VALIDATION_LOCKED: L('Failover and automatic recovery are locked OFF while GATEWAY_LIVE_VALIDATION=1 is active. Restart without it to enable them.', '目前處於即時驗證模式（GATEWAY_LIVE_VALIDATION=1），故障轉移與自動恢復已鎖定關閉，請移除該環境變數並重啟。', '当前处于实时验证模式（GATEWAY_LIVE_VALIDATION=1），故障转移与自动恢复已锁定关闭，请移除该环境变量并重启。'),
    OAUTH_ACCOUNT_MISMATCH: L('Signed into a different Google account than the one selected. No account was modified; try again with the matching Google account.', '登入了與所選目標不同的 Google 帳戶，系統未作任何變更；請使用對應的 Google 帳戶重試。', '登录了与所选目标不同的 Google 账号，系统未作任何改动；请使用对应的 Google 账号重试。'),
    INVALID_CALLBACK_URL: L('Paste the full http://localhost/... redirect URL (or query string) from the browser address bar after Google sign-in.', '請貼上 Google 登入後瀏覽器網址列的完整 http://localhost/... 重新導向網址（或查詢參數）。', '请粘贴 Google 登录后浏览器地址栏的完整 http://localhost/... 重定向网址（或查询参数）。'),
    INVALID_LOGIN_STATE: L('This callback URL does not match the current sign-in flow. Copy the redirect URL from the latest Google sign-in tab and try again.', '此回呼網址與目前的登入流程不符，請複製最新 Google 登入分頁的重新導向網址再試。', '此回调网址与当前的登录流程不符，请复制最新 Google 登录标签页的重定向网址再试。'),
    LOGIN_ALREADY_USED: L('This sign-in flow has already received a callback. Checking completion status now.', '此登入流程已收到回呼，正在確認完成狀態。', '此登录流程已收到回调，正在确认完成状态。'),
    LOGIN_DECLINED: L('Google sign-in was declined or cancelled in the authorization tab.', 'Google 登入已在授權分頁中被拒絕或取消。', 'Google 登录已在授权标签页中被拒绝或取消。'),
    OAUTH_ACCESS_DENIED: L('Google rejected authorization for this account or OAuth client. Check account eligibility and Google policies.', 'Google 拒絕了此帳戶或 OAuth 用戶端的授權。請檢查帳戶資格及 Google 政策設定。', 'Google 拒绝了此账号或 OAuth 客户端的授权。请检查账号资格及 Google 政策设置。'),
    OAUTH_INVALID_GRANT: L('The Google authorization code was rejected or expired. Start sign-in again.', 'Google 授權碼已被拒絕或已過期，請重新開始登入。', 'Google 授权码已被拒绝或已过期，请重新开始登录。'),
    OAUTH_INVALID_CLIENT: L('The OAuth client configuration was rejected by Google.', 'OAuth 用戶端設定被 Google 拒絕。', 'OAuth 客户端配置被 Google 拒绝。'),
    OAUTH_UNAUTHORIZED_CLIENT: L('This OAuth client is not authorized for the requested sign-in flow.', '此 OAuth 用戶端未獲授權執行此登入流程。', '此 OAuth 客户端未获授权执行此登录流程。'),
    OAUTH_INVALID_SCOPE: L('Google rejected the requested OAuth scopes for this account.', 'Google 拒絕了此帳戶所請求的 OAuth 權限範圍。', 'Google 拒绝了此账号所请求的 OAuth 权限范围。'),
    OAUTH_REJECTED: L('Google rejected the OAuth token exchange.', 'Google 拒絕了 OAuth 權杖交換。', 'Google 拒绝了 OAuth 令牌交换。'),
    OAUTH_TIMEOUT: L('Google token exchange timed out. Check network or proxy settings (HTTPS_PROXY) and retry.', 'Google 權杖交換逾時，請檢查網路或代理設定（HTTPS_PROXY）後重試。', 'Google 令牌交换超时，请检查网络或代理设置（HTTPS_PROXY）后重试。'),
    OAUTH_PROXY_ERROR: L('Google token exchange failed through the configured proxy. Check proxy settings and retry.', '經由代理伺服器進行 Google 權杖交換失敗，請檢查代理設定後重試。', '通过代理服务器进行 Google 令牌交换失败，请检查代理设置后重试。'),
    OAUTH_NETWORK_ERROR: L('Could not reach Google to complete token exchange. Check network or proxy settings and retry.', '無法連線至 Google 完成權杖交換，請檢查網路或代理設定後重試。', '无法连接至 Google 完成令牌交换，请检查网络或代理设置后重试。'),
    OAUTH_INVALID_RESPONSE: L('Google returned an invalid token response. Check network or proxy interception and retry.', 'Google 回傳了無效的權杖回應，請檢查網路或代理攔截設定後重試。', 'Google 返回了无效的令牌响应，请检查网络或代理拦截设置后重试。'),
    OAUTH_FLOW_EXPIRED: L('This sign-in flow has expired. Start Google sign-in again.', '此登入流程已到期，請重新開始 Google 登入。', '此登录流程已过期，请重新开始 Google 登录。'),
    OAUTH_FLOW_NOT_PENDING: L('This sign-in flow is no longer waiting for a callback. Checking latest status.', '此登入流程已不再等候回呼，正在確認最新狀態。', '此登录流程已不再等待回调，正在确认最新状态。'),
    ACCOUNT_LIMIT: L('Maximum of 64 accounts reached. Remove an unused account before adding a new one.', '已達 64 個帳戶上限，請先移除未使用的帳戶再新增。', '已达 64 个账号上限，请先移除未使用的账号再添加。'),
    SUBSCRIPTION_REFRESH_THROTTLED: L('Checked within the last 30s — please wait briefly before checking again.', '剛於 30 秒內查詢過，請稍候再試。', '刚于 30 秒内查询过，请稍后再试。'),
    QUOTA_REFRESH_THROTTLED: L('Refreshed within the last 30s — please wait briefly before refreshing again.', '剛於 30 秒內更新過，請稍候再試。', '刚于 30 秒内更新过，请稍后再试。'),
    SUBSCRIPTION_RATE_LIMITED: L('Google temporarily rate-limited subscription lookups. Wait briefly and retry.', 'Google 暫時限制訂閱查詢頻率，請稍後重試。', 'Google 暂时限制订阅查询频率，请稍后重试。'),
    QUOTA_RATE_LIMITED: L('Google temporarily rate-limited usage lookups. Wait briefly and retry.', 'Google 暫時限制用量查詢頻率，請稍後重試。', 'Google 暂时限制用量查询频率，请稍后重试。'),
    QUOTA_AUTH_REJECTED: L('Google rejected the quota lookup (GetUsageInfo). Google Workspace or managed accounts may not expose consumer quota windows, so chat may still work; if sign-in expired or chat also fails, reconnect this account.', 'Google 拒絕了配額查詢（GetUsageInfo）。Google Workspace 或受管帳戶可能不支援消費版配額視窗，對話仍可能正常；若登入已過期或對話亦失敗，請重新連接此帳戶。', 'Google 拒绝了配额查询（GetUsageInfo）。Google Workspace 或托管账号可能不支持消费版配额窗口，对话仍可能正常；若登录已过期或对话也失败，请重新连接此账号。'),
    INVALID_PREFIX_CACHE_CLEAR: L('Invalid prefix-cache clear request. Please refresh and try again.', '無效的前綴重用清理請求，請重新整理後重試。', '无效的前缀复用清理请求，请刷新后重试。'),
    ACCOUNT_NOT_FOUND: L('This account was not found. Refresh to view the latest pool.', '找不到此帳戶，請重新整理以檢視最新帳戶池。', '找不到此账户，请刷新以查看最新账户池。'),
    UNSUPPORTED_NATIVE_TOOL_REPORT:
      error?.nativeToolReportReason === 'report_limit'
        ? L('The native status report limit was exceeded and the response could not be verified. This turn was stopped. Do not retry the same request unchanged.', '原生狀態報告數量超出上限，無法驗證回應，已停止此次請求。請勿原樣重試同一請求。', '原生状态报告数量超出上限，无法验证响应，已停止此次请求。请勿原样重试同一请求。')
        : (error?.nativeToolReportReason === 'unverified_report' || error?.nativeToolReportReason === 'invalid_report')
          ? L('The native status report could not be verified. This turn was stopped. Do not retry the same request unchanged.', '無法驗證原生狀態報告，已停止此次請求。請勿原樣重試同一請求。', '无法验证原生状态报告，已停止此次请求。请勿原样重试同一请求。')
          : L('Gemini tried to run a built-in tool (such as image, music, video, or code execution), which is disabled in text chat. Specify a text/code format (e.g. SVG or ASCII), or use /v1/images/generations, /v1/music/generations, or /v1/videos/generations.', 'Gemini 嘗試執行內建工具（例如生圖、音樂、影片或程式碼執行），純文字對話已停用此行為。請明確要求文字／程式碼格式（如 SVG 或 ASCII），或改用 /v1/images/generations、/v1/music/generations、/v1/videos/generations。', 'Gemini 尝试运行内置工具（如生图、音乐、视频或代码执行），纯文本对话已禁用此行为。请明确要求文本／代码格式（如 SVG 或 ASCII），或改用 /v1/images/generations、/v1/music/generations、/v1/videos/generations。'),
    UNSUPPORTED_NATIVE_TOOL_EVENT: L('Gemini tried to run a built-in tool (such as image, music, video, or code execution), which is disabled in text chat. Specify a text/code format (e.g. SVG or ASCII), or use /v1/images/generations, /v1/music/generations, or /v1/videos/generations.', 'Gemini 嘗試執行內建工具（例如生圖、音樂、影片或程式碼執行），純文字對話已停用此行為。請明確要求文字／程式碼格式（如 SVG 或 ASCII），或改用 /v1/images/generations、/v1/music/generations、/v1/videos/generations。', 'Gemini 尝试运行内置工具（如生图、音乐、视频或代码执行），纯文本对话已禁用此行为。请明确要求文本／代码格式（如 SVG 或 ASCII），或改用 /v1/images/generations、/v1/music/generations、/v1/videos/generations。'),
    DEMO_ONLY: L('Demo only: this action did not contact a provider.', '僅為示範，此操作沒有連接供應商。'),
  };
  return `${messages[code] || L('The operation failed. Your current view and input have been retained. Check sanitized server diagnostics.', '操作失敗，已保留目前畫面及輸入。請檢查已清理的伺服器診斷資料。')} (${code}${error?.status ? ` · HTTP ${error.status}` : ''})`;
}

async function api(path, { method = 'GET', data, signal, onResponse } = {}) {
  const demoApi = hooks.demoApi;
  if (DEMO) return demoApi(path, method, data);
  const headers = { Accept: 'application/json' };
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && path !== '/login') {
    if (!S.authenticated || !S.csrf) throw { code: 'UNAUTHORIZED', status: 401 };
    headers['X-CSRF-Token'] = S.csrf;
  }
  let response;
  try { response = await fetch(`/admin/api${path}`, { method, headers, credentials: 'same-origin', body: data === undefined ? undefined : JSON.stringify(data), signal, cache: 'no-store', redirect: 'error' }); }
  catch (error) { if (error.name === 'AbortError') throw error; throw { code: 'NETWORK_ERROR' }; }
  onResponse?.(response);
  let result = null;
  try { if (response.status !== 204) result = await response.json(); } catch { if (response.ok) throw { code: 'INVALID_RESPONSE', status: response.status }; }
  if (!response.ok) {
    const payloadCode = result?.error?.code;
    const error = {
      code: payloadCode || (response.status === 401 ? (path === '/login' ? 'INVALID_PASSWORD' : 'UNAUTHORIZED') : 'REQUEST_FAILED'),
      status: response.status,
      ...(typeof result?.error?.native_tool_report_reason === 'string'
        ? { nativeToolReportReason: result.error.native_tool_report_reason }
        : {}),
    };
    if (response.status === 401 && path !== '/login' && payloadCode === 'ADMIN_LOGIN_REQUIRED') hooks.expireSession();
    throw error;
  }
  return result || {};
}

function closeDialog() {
  const dialog = $('action-dialog');
  const wasOpen = Boolean(dialog.open);
  const focus = D.returnFocus, returnSelector = D.returnSelector;
  D.generation++; D.busy = false; D.returnFocus = null; D.returnSelector = null; D.cleanup?.(); D.cleanup = null; clearTimeout(toast.dialogTimer);
  if (wasOpen) dialog.close(); dialog.replaceChildren();
  if (!wasOpen) return;
  if (focus && focus !== document.body && focus.isConnected && !focus.disabled && focus.getClientRects?.().length) focus.focus({ preventScroll: true }); else if (returnSelector && [...document.querySelectorAll(returnSelector.selector)].some(node => node.getClientRects().length)) restoreFocus(returnSelector); else (S.selectedAccountId && !$('account-drawer')?.hidden ? $('account-drawer') : $('main'))?.focus({ preventScroll: true });
}
$('action-dialog').addEventListener('cancel', event => { event.preventDefault(); if (!D.busy) closeDialog(); });
function openDialog(title, description, content, onSubmit, submitText = t('confirm'), danger = false) {
  const dialog = $('action-dialog');
  if (!dialog.open) { D.returnFocus = document.activeElement; D.returnSelector = captureFocus(); }
  D.cleanup?.(); D.cleanup = null; D.busy = false; const generation = ++D.generation;
  const error = notice('', 'rose', { id: 'dialog-error', role: 'alert', hidden: true });
  const cancel = btn(onSubmit ? t('cancel') : t('close'), closeDialog, { id: 'dialog-cancel', autofocus: true });
  const submit = el('button', { type: 'submit', id: 'dialog-confirm', class: danger ? 'danger' : 'primary' }, submitText);
  const form = el('form', { id: 'dialog-form', onSubmit: async event => {
    event.preventDefault(); if (!onSubmit || D.busy || generation !== D.generation) return;
    D.busy = true; error.hidden = true; cancel.disabled = true; submit.disabled = true; submit.textContent = t('loading');
    const epoch = S.epoch;
    try {
      const result = await onSubmit();
      if (generation === D.generation && epoch === S.epoch && result !== false) {
        const dt = $('dialog-toast');
        const pendingMsg = dt && !dt.hidden && dt.textContent ? dt.textContent : '';
        closeDialog();
        if (pendingMsg) toast(pendingMsg);
      }
    }
    catch (err) { if (generation === D.generation && epoch === S.epoch && S.authenticated) { error.textContent = safeError(err); error.hidden = false; error.setAttribute('tabindex', '-1'); error.focus(); } }
    finally { if (generation === D.generation) { D.busy = false; cancel.disabled = false; submit.disabled = false; submit.textContent = submitText; } }
  } }, el('h2', { id: 'dialog-title' }, title), el('p', { id: 'dialog-description' }, description), content, error, el('div', { class: 'dialog-actions' }, cancel, onSubmit && submit));
  const dialogToast = el('div', { id: 'dialog-toast', class: 'dialog-toast', role: 'status', 'aria-live': 'polite', hidden: true });
  dialog.replaceChildren(form, dialogToast); if (!dialog.open) dialog.showModal(); cancel.focus();
  return form;
}
function confirmDialog(title, description, context, action, submitText = t('confirm'), danger = false) {
  return openDialog(title, description, el('div', { class: 'dialog-context' }, context), action, submitText, danger);
}
function labelDialog(title, description, value, submitText, action) {
  const input = el('input', { id: 'dialog-label', name: 'label', required: true, maxlength: '120', value, autocomplete: 'off' });
  openDialog(title, description, el('label', { for: 'dialog-label' }, t('label'), input), async () => { const label = input.value.trim(); if (!label) { input.setCustomValidity(L('Enter a label.', '請輸入標籤。')); input.reportValidity(); return false; } return action(label); }, submitText);
  input.addEventListener('input', () => input.setCustomValidity('')); input.focus();
}
async function mutationDone(message = t('saved')) { closeDialog(); toast(DEMO ? `${t('demo')} · ${message}` : message); await hooks.refresh(); }

// gemini-auto lets upstream Auto decide thinking (caller hints are omitted).
function playgroundThinkingLevel(model) { return model === 'gemini-auto' ? null : 2; }
function claudeCodeSnippet(origin, model = 'gemini-neon') {
  const cleanOrigin = String(origin || '').replace(/\/v1(?:beta)?\/?$/, '').replace(/\/+$/, '');
  const head = L(
    '# Claude Code / Anthropic /v1/messages (appends /v1/messages automatically — omit /v1)',
    '# Claude Code / Anthropic /v1/messages（會自動附加 /v1/messages，切勿加上 /v1）',
    '# Claude Code / Anthropic /v1/messages（会自动附加 /v1/messages，切勿加上 /v1）',
  );
  const aliases = L(
    '# Also maps: claude-opus-* / claude-sonnet-* -> gemini-neon · claude-haiku-* -> gemini-helium',
    '# 亦自動對應：claude-opus-* / claude-sonnet-* -> gemini-neon · claude-haiku-* -> gemini-helium',
    '# 也自动映射：claude-opus-* / claude-sonnet-* -> gemini-neon · claude-haiku-* -> gemini-helium',
  );
  return `${head}\n${aliases}\nexport ANTHROPIC_BASE_URL=${JSON.stringify(cleanOrigin)}\nexport ANTHROPIC_AUTH_TOKEN="\${GEMINI_GATEWAY_KEY:-<YOUR_GATEWAY_API_KEY>}"\nexport ANTHROPIC_MODEL=${JSON.stringify(model || 'gemini-neon')}\nclaude`;
}
function geminiCliSnippet(origin, model = 'gemini-neon') {
  const cleanOrigin = String(origin || '').replace(/\/v1(?:beta)?\/?$/, '').replace(/\/+$/, '');
  const head = L(
    '# Gemini CLI / Google Gemini /v1beta (appends /v1beta/models/... automatically — do NOT append /v1 or /v1beta)',
    '# Gemini CLI / Google Gemini /v1beta（會自動附加 /v1beta/models/...，切勿加上 /v1 或 /v1beta）',
    '# Gemini CLI / Google Gemini /v1beta（会自动附加 /v1beta/models/...，切勿加上 /v1 或 /v1beta）',
  );
  const aliases = L(
    '# Auto-aliases on /v1beta: gemini-2.5-pro -> gemini-neon · gemini-2.5-flash -> gemini-helium · gemini-2.5-flash-lite -> gemini-auto',
    '# /v1beta 自動對應：gemini-2.5-pro -> gemini-neon · gemini-2.5-flash -> gemini-helium · gemini-2.5-flash-lite -> gemini-auto',
    '# /v1beta 自动映射：gemini-2.5-pro -> gemini-neon · gemini-2.5-flash -> gemini-helium · gemini-2.5-flash-lite -> gemini-auto',
  );
  const sdk = `# @google/genai SDK: new GoogleGenAI({ apiKey: process.env.GEMINI_GATEWAY_KEY, httpOptions: { baseUrl: ${JSON.stringify(cleanOrigin)} } })`;
  return `${head}\n${aliases}\n${sdk}\nexport GOOGLE_GEMINI_BASE_URL=${JSON.stringify(cleanOrigin)}\nexport GEMINI_API_KEY="\${GEMINI_GATEWAY_KEY:-<YOUR_GATEWAY_API_KEY>}"\ngemini -m ${JSON.stringify(model || 'gemini-neon')}`;
}
function presetSnippetText(preset = S.preset) {
  const base = gatewayBaseUrl(), origin = base.replace(/\/v1\/?$/, '');
  if (preset === 'claude') return claudeCodeSnippet(origin, 'gemini-neon');
  if (preset === 'gemini') return geminiCliSnippet(origin, 'gemini-neon');
  if (preset === 'cline') {
    return `// Plan / Daily Flagship: gemini-neon (256k Pro · ~1.6-2x quota; gemini-argon aliases here)\n// Fast / High-Volume:    gemini-helium (256k · ~2x faster)\n// Google AI Pro / Ultra: gemini-carbon\n{\n  "apiProvider": "openai",\n  "openAiBaseUrl": ${JSON.stringify(base)},\n  "openAiModelId": "gemini-neon"\n}`;
  }
  if (preset === 'mcp') {
    return JSON.stringify({ mcpServers: { 'gemini-app': { type: 'http', url: gatewayMcpUrl(), headers: { Authorization: 'Bearer ${GEMINI_GATEWAY_KEY}' } } } }, null, 2);
  }
  if (preset === 'curl') {
    return `curl ${JSON.stringify(`${base}/chat/completions`)} \\\n  -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"gemini-neon","messages":[{"role":"user","content":"Hi"}]}'`;
  }
  return `model = "gemini-neon" # 256k Pro (~1.6-2x quota vs gemini-helium)\nmodel_provider = "gemini_app2api"\n[model_providers.gemini_app2api]\nbase_url = ${JSON.stringify(base)}\nenv_key = "GEMINI_GATEWAY_KEY"\nwire_api = "responses"`;
}
function snippet() {
  const origin = gatewayOrigin('<GATEWAY_ORIGIN>');
  const base = `${origin}/v1`, mcpUrl = `${origin}/mcp`;
  const model = S.clientModel || '<MODEL_ID>';
  const thinkingLevel = playgroundThinkingLevel(model);
  if (S.snippet === 'claude') return claudeCodeSnippet(origin, S.clientModel || 'gemini-neon');
  if (S.snippet === 'gemini') return geminiCliSnippet(origin, S.clientModel || 'gemini-neon');
  if (S.snippet === 'python') return `import os\nfrom openai import OpenAI\n\nclient = OpenAI(\n    base_url=${JSON.stringify(base)},\n    api_key=os.environ["GEMINI_GATEWAY_KEY"],\n)\nresponse = client.chat.completions.create(\n    model=${JSON.stringify(model)},\n    messages=[{"role": "user", "content": "Hello"}],${thinkingLevel !== null ? `\n    extra_body={"thinking_level": ${thinkingLevel}},` : ''}\n)\nprint(response.choices[0].message.content)`;
  if (S.snippet === 'javascript') return `import OpenAI from "openai";\n\nconst client = new OpenAI({\n  baseURL: ${JSON.stringify(base)},\n  apiKey: process.env.GEMINI_GATEWAY_KEY,\n});\nconst response = await client.chat.completions.create({\n  model: ${JSON.stringify(model)},\n  messages: [{ role: "user", content: "Hello" }],${thinkingLevel !== null ? `\n  thinking_level: ${thinkingLevel},` : ''}\n});\nconsole.log(response.choices[0].message.content);`;
  if (S.snippet === 'mcp-http') return JSON.stringify({ mcpServers: { 'gemini-app': { type: 'http', url: mcpUrl, headers: { Authorization: 'Bearer ${GEMINI_GATEWAY_KEY}' } } } }, null, 2);
  if (S.snippet === 'mcp-stdio') {
    return JSON.stringify({ mcpServers: { 'gemini-app': { command: 'node', args: ['/absolute/path/to/gemini-app2api/bin/gemini-gateway', 'mcp'], env: { GEMINI_GATEWAY_URL: origin, GEMINI_GATEWAY_API_KEY: '${GEMINI_GATEWAY_KEY}' } } } }, null, 2);
  }
  return `curl ${JSON.stringify(`${base}/chat/completions`)} \\\n  -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify({ model, messages: [{ role: 'user', content: 'Hello' }], ...(thinkingLevel !== null ? { thinking_level: thinkingLevel } : {}) }, null, 2).replace(/'/g, "'\\''")}'`;
}
function clientSnippetHelp(snippetType = S.snippet, model = S.clientModel) {
  if (snippetType === 'claude') {
    return L(
      'Claude Code (Anthropic /v1/messages) · ANTHROPIC_BASE_URL must be the gateway origin without /v1 because Claude Code and Anthropic SDKs append /v1/messages automatically. Route-scoped claude-opus-*, claude-sonnet-*, and claude-haiku-* aliases also map automatically.',
      'Claude Code（Anthropic /v1/messages）· Claude Code 與 Anthropic SDK 會自動附加 /v1/messages，因此 ANTHROPIC_BASE_URL 必須為不含 /v1 的閘道根網址；claude-opus-*、claude-sonnet-* 與 claude-haiku-* 亦會自動對應。',
      'Claude Code（Anthropic /v1/messages）· Claude Code 与 Anthropic SDK 会自动附加 /v1/messages，因此 ANTHROPIC_BASE_URL 必须为不含 /v1 的网关根地址；claude-opus-*、claude-sonnet-* 与 claude-haiku-* 也会自动映射。',
    );
  }
  if (snippetType === 'gemini') {
    return L(
      'Gemini CLI & @google/genai (Google Gemini /v1beta) · Set GOOGLE_GEMINI_BASE_URL (or httpOptions.baseUrl) to the gateway origin without /v1 or /v1beta; SDKs append /v1beta/models/... automatically. Authenticates via x-goog-api-key or Bearer, and aliases gemini-2.5-pro -> gemini-neon and gemini-2.5-flash -> gemini-helium.',
      'Gemini CLI 與 @google/genai（Google Gemini /v1beta）· 請將 GOOGLE_GEMINI_BASE_URL（或 httpOptions.baseUrl）設為不含 /v1 或 /v1beta 的閘道根網址；SDK 會自動附加 /v1beta/models/...。支援 x-goog-api-key 或 Bearer 金鑰，並自動將 gemini-2.5-pro 對應至 gemini-neon、gemini-2.5-flash 對應至 gemini-helium。',
      'Gemini CLI 与 @google/genai（Google Gemini /v1beta）· 请将 GOOGLE_GEMINI_BASE_URL（或 httpOptions.baseUrl）设为不含 /v1 或 /v1beta 的网关根地址；SDK 会自动附加 /v1beta/models/...。支持 x-goog-api-key 或 Bearer 密钥，并自动将 gemini-2.5-pro 映射至 gemini-neon、gemini-2.5-flash 映射至 gemini-helium。',
    );
  }
  if (snippetType === 'mcp-http') {
    return L('Streamable HTTP MCP JSON (Claude Code / Cursor / Windsurf / Cline) · exposes ask_gemini, gemini_search, and gemini_quota via Bearer API keys. VS Code uses top-level "servers" and Codex CLI uses [mcp_servers.gemini_app] TOML; replace ${GEMINI_GATEWAY_KEY} if your client does not expand env vars.', 'Streamable HTTP MCP 嚴格 JSON（適用 Claude Code / Cursor / Windsurf / Cline）· 透過 Bearer API 金鑰提供 ask_gemini、gemini_search 與 gemini_quota。VS Code 須改用頂層 "servers"，Codex CLI 須使用 [mcp_servers.gemini_app] TOML；若客戶端不支援環境變數展開請自行替換。');
  }
  if (snippetType === 'mcp-stdio') {
    return L('stdio MCP bridge (e.g. Claude Desktop) · point args[0] to your local deployed gemini-app2api/bin/gemini-gateway path. Forwards JSON-RPC over stdin/stdout to POST /mcp using GEMINI_GATEWAY_URL + GEMINI_GATEWAY_API_KEY.', 'stdio MCP 橋接（如 Claude Desktop）· 請將 args[0] 改為你本機部署的 gemini-app2api/bin/gemini-gateway 絕對路徑，透過 stdin/stdout 轉發 JSON-RPC 至 POST /mcp。');
  }
  if (playgroundThinkingLevel(model) === null) {
    return L('Chat Completions example · gemini-auto lets Gemini choose mode and thinking level automatically (no thinking_level hint is sent). The resolved level must be read from the actual response.', 'Chat Completions 範例 · gemini-auto 由 Gemini 自動決定模式與思考深度（不發送 thinking_level 提示）。實際 resolved level 須以真實回應為準。', 'Chat Completions 示例 · gemini-auto 由 Gemini 自动决定模式与思考深度（不发送 thinking_level 提示）。实际 resolved level 须以真实响应为准。');
  }
  return L('Chat Completions example · requested thinking level 2. The resolved level must be read from the actual response, not assumed.', 'Chat Completions 範例 · 請求 thinking level 2。實際 resolved level 須以真實回應為準，不應假定相同。');
}

export {
  $,
  STATIC_DEMO,
  DEMO,
  pref,
  savePref,
  savedLang,
  createRequestFilters,
  S,
  GITHUB_REPO_URL,
  GEMINI_ACTIVITY_URL,
  updates,
  revealedKeys,
  D,
  OAuth,
  TELEMETRY_ERROR_CATEGORIES,
  editableSettings,
  hooks,
  paths,
  el,
  svg,
  icon,
  btn,
  link,
  badge,
  notice,
  mono,
  finite,
  num,
  date,
  duration,
  empty,
  table,
  panel,
  body,
  definition,
  select,
  fold,
  navLink,
  metric,
  latencyChart,
  relativeTime,
  formatResetCountdown,
  formatBytes,
  readableMilliseconds,
  telemetryErrorLabel,
  telemetryErrorChips,
  brandMark,
  versionTag,
  brand,
  gatewayOrigin,
  gatewayBaseUrl,
  gatewayMcpUrl,
  mcpEndpointEnabled,
  accountName,
  accountDisplayName,
  accountPriorityValue,
  accountCoolingDown,
  accountAuthBroken,
  accountNeedsSignIn,
  accountAtCapacity,
  accountRoutingEligible,
  accountRoutingLabel,
  accountStatus,
  accountIdentity,
  quotaRefreshBlockReason,
  NORMAL_REQUEST_PATHS,
  KNOWN_REQUEST_PATHS,
  normalizeKnownRequestPath,
  isNormalRequest,
  playgroundThinkingLevel,
  claudeCodeSnippet,
  geminiCliSnippet,
  presetSnippetText,
  snippet,
  clientSnippetHelp,
  modelEvidence,
  modelEvidenceLabel,
  localRoutingState,
  descriptions,
  routeHash,
  readRouteHash,
  toast,
  copy,
  download,
  captureFocus,
  ensureVisibleInDrawer,
  restoreFocus,
  restoreDisplacedAccountFocus,
  keepDrawerFocus,
  setBackgroundInert,
  safeError,
  api,
  closeDialog,
  openDialog,
  confirmDialog,
  labelDialog,
  mutationDone,
};
