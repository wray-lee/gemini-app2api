/* Daily admin contract: Accounts first; three horizontal daily destinations. White/zinc
 * and charcoal surfaces, one blue accent, 4/8px spacing, 8px controls/12px panels.
 * Identity, enable, Current usage then Weekly limit, Test, More. Never infer quota
 * identities from positions/paths; unknown stays unknown. Technical evidence is opt-in.
 * Visible-session read-only bulk refresh, never background generation or OAuth. */
'use strict';

import { L, t } from './i18n.js';
import {
  $,
  STATIC_DEMO,
  DEMO,
  createRequestFilters,
  S,
  GITHUB_REPO_URL,
  updates,
  revealedKeys,
  D,
  OAuth,
  editableSettings,
  savePref,
  el,
  svg,
  icon,
  btn,
  link,
  badge,
  notice,
  mono,
  date,
  empty,
  select,
  navLink,
  brandMark,
  brand,
  gatewayBaseUrl,
  accountName,
  accountDisplayName,
  accountRoutingEligible,
  accountRoutingLabel,
  descriptions,
  routeHash,
  readRouteHash,
  toast,
  copy,
  captureFocus,
  ensureVisibleInDrawer,
  restoreFocus,
  restoreDisplacedAccountFocus,
  keepDrawerFocus,
  safeError,
  api,
  closeDialog,
  openDialog,
  confirmDialog,
  mutationDone,
  hooks,
} from './state.js';
import { setDemoScenario } from './demo.js';
import { subscriptionPending, scanAccountStatus } from './account-privacy.js';
import {
  quotaPending,
  modelTests,
  clearAccountState,
  startBulkRefresh,
  clearAccountCardSelection,
  closeAccountDrawer,
  renderAccountDrawer,
  accountsPage,
  termsEvidenceView,
} from './accounts.js';
import {
  overviewPage,
  sessionsPage,
  requestsPage,
  exportRequests,
  modelsPage,
  playgroundPage,
  keyAccessAccounts,
  keysPage,
  updateNotice,
  checkVersion,
  prefixCachePage,
  settingsPage,
  settingsDirty,
} from './views.js';

function applyPreferences() {
  document.documentElement.lang = S.lang;
  document.documentElement.dataset.theme = S.theme;
  const pageTitle = S.authenticated ? t(S.route) : L('Sign in', '登入', '登录');
  document.title = `${pageTitle} · Gemini App2API`;
  $('skip-link').textContent = L('Skip to content', '跳至內容');
}
function preferenceControls() {
  const langs = [
    ['en', 'EN', 'English'],
    ['zh-HK', '繁', '繁體中文'],
    ['zh-CN', '简', '简体中文'],
  ];
  return [
    el('div', { class: 'lang-switch', id: 'language-switch', role: 'group', 'aria-label': L('Language', '語言', '语言') },
      langs.map(([code, short, full]) => btn(short, () => {
        if (S.lang === code) return;
        S.lang = code;
        savePref('gemini_lang', S.lang);
        applyPreferences();
        render();
      }, {
        id: `lang-${code}`,
        class: 'lang-option',
        lang: code,
        'data-lang': code,
        'aria-pressed': String(S.lang === code),
        'aria-label': `${short} — ${full}`,
        title: full,
      }))),
    btn(icon(S.theme === 'dark' ? 'sun' : 'moon'), () => { S.theme = S.theme === 'dark' ? 'light' : 'dark'; savePref('gemini_theme', S.theme); render(); }, { id: 'theme-toggle', class: 'icon-button', 'aria-label': L('Toggle light / dark theme', '切換日間／夜間主題', '切换浅色／深色主题') }),
  ];
}

function expireSession() {
  clearAccountState();
  revealedKeys.clear();
  S.epoch++; S.routeEpoch++; S.authenticated = false; S.csrf = ''; S.overview = null; S.accounts = null; S.keys = null; S.keyAccounts = null; S.settings = null; S.draft = null; S.diagnostics = null; S.diagnosticsAt = null; S.diagnosticsOpen = false; S.diagnosticsBusy = false; S.prefixCache = null; S.prefixCacheBusy = false; S.prefixCacheError = ''; S.configCopied = false; S.lastInspectedRequestId = ''; S.folds = {}; S.deepLink = {}; S.accountNotice = '';
  S.accountQuery = ''; S.accountStatus = ''; S.accountAttention = false; S.accountCategory = ''; S.accountQuickFilter = ''; S.accountPlan = ''; S.selectedAccountId = ''; S.pendingAccountLookup = ''; S.sessionQuery = '';
  S.filters = createRequestFilters(S.filters?.size || 10);
  closeAccountDrawer(false);
  S.loginAcceptTerms = false;
  S.lastLoaded = null; S.error = ''; S.settingsError = ''; S.settingsSaved = false; S.diagnosticsError = ''; S.testError = '';
  S.prompt = ''; S.output = ''; S.testResult = null; S.loginError = L('Your session has expired. Sign in again.', '登入階段已過期，請重新登入。');
  clearInterval(S.timer); clearTimeout(S.bulkPoll); S.timer = null; S.bulkPoll = null; S.bulkJob = null; S.bulkBusy = false; S.bulkError = ''; S.nextAuto = 0; S.loading = false;
  if (S.testController) S.testController.abort(); closeDialog();
  if (!S.authRequired && !S.checkingSession) { S.checkingSession = true; void boot(); } else render();
}

function renderLogin() {
  if (S.checkingSession) { $('app').replaceChildren(el('main', { id: 'main', class: 'login-area', 'aria-busy': 'true' }, el('p', { role: 'status' }, L('Opening workspace…', '正在開啟工作區…')))); return; }
  const password = el('input', { id: 'admin-password', type: 'password', name: 'password', required: true, autocomplete: 'current-password', maxlength: '1024', disabled: S.checkingSession, 'aria-describedby': S.loginError ? 'login-error' : null, 'aria-invalid': S.loginError ? 'true' : null });
  const error = notice(S.loginError, 'rose', { id: 'login-error', role: 'alert', hidden: !S.loginError });
  const submit = el('button', { type: 'submit', class: 'primary', id: 'login-submit', disabled: S.checkingSession }, S.checkingSession ? L('Checking session…', '正在檢查登入階段…') : L('Sign in to workspace', '登入工作區'), icon('arrow'));
  const form = el('form', { id: 'login-form', onSubmit: async event => {
    event.preventDefault(); if (submit.disabled) return; submit.disabled = true; password.readOnly = true; submit.textContent = t('loading'); error.hidden = true; password.removeAttribute('aria-invalid'); password.removeAttribute('aria-describedby');
    try {
      const result = await api('/login', { method: 'POST', data: { password: password.value } });
      if (!result.csrf) throw { code: 'INVALID_RESPONSE' };
      password.value = ''; S.csrf = result.csrf; S.authRequired = result.authRequired !== false; S.authenticated = true; S.loginError = ''; applyRouteFromHash(); render(); await refresh();
    } catch (err) { S.loginError = safeError(err); error.textContent = S.loginError; error.hidden = false; password.setAttribute('aria-describedby', 'login-error'); password.setAttribute('aria-invalid', 'true'); password.focus(); }
    finally { submit.disabled = false; password.readOnly = false; submit.replaceChildren(L('Sign in to workspace', '登入工作區'), icon('arrow')); }
  } }, el('label', { for: 'admin-password' }, L('Admin password', '管理員密碼'), password), submit);
  const demoUrl = new URL(location.href); demoUrl.searchParams.set('demo', '1'); demoUrl.hash = 'accounts';
  $('app').replaceChildren(el('div', { class: 'login-shell' },
    el('aside', { class: 'login-story' }, brand(), el('div', {}, el('div', { class: 'eyebrow' }, L('YOUR GATEWAY. YOUR CONTROL.', '你的閘道，由你掌控。')),
      el('h1', {}, L('A clear view of', '清晰掌握'), el('br'), el('em', {}, L('every connection.', '每個連線。'))),
      el('p', { class: 'intro' }, L('One workspace for your native-direct gateway. Manage the account pool, follow requests, and connect your tools with confidence.', '在同一工作區管理原生直連閘道。管理帳戶池、追蹤請求，並安心連接你的工具。')),
      el('div', { class: 'login-principles' }, el('div', {}, el('span', {}, L('Transport', '傳輸')), mono('native-direct')), el('div', {}, el('span', {}, L('Tool protocol', '工具協議')), el('span', {}, L('Prompt-based · caller-executed', '提示詞協議 · 由呼叫端執行'))), el('div', {}, el('span', {}, L('Access', '存取')), el('span', {}, L('Session-protected administration', '登入階段保護管理介面'))))),
      el('footer', { class: 'login-foot' }, el('span', {}, 'Gemini App2API'), el('span', {}, L('Self-hosted. Independently operated.', '自行託管，獨立營運。')))),
    el('main', { class: 'login-area', id: 'main', tabindex: '-1' }, el('div', { class: 'toolbar login-tools' }, preferenceControls()), el('div', { class: 'login-form' },
      el('p', { class: 'eyebrow' }, L('PRIVATE WORKSPACE', '私人工作區')), el('h2', {}, L('Welcome back.', '歡迎回來。')),
      el('p', { class: 'muted' }, L('Sign in with the admin password configured on your gateway. This is not your Google password.', '使用閘道設定的管理員密碼登入，並非 Google 密碼。')),
      DEMO ? badge(L('Demo · no network', '示範 · 不會連線'), 'amber') : null, error,
      DEMO ? btn(L('Return to demo workspace', '返回示範工作區'), () => { S.authenticated = true; applyRouteFromHash(); render(); refresh(); }, { id: 'demo-enter', class: 'primary' }) : form,
      el('p', { class: 'login-security' }, icon('lock'), L('Protected by an HttpOnly session. Use HTTPS when accessing remotely.', '使用 HttpOnly 登入階段保護。遠端存取時請使用 HTTPS。')),
      el('div', { class: 'login-demo' }, L('Just exploring?', '想先看看？'), el('a', { href: demoUrl.href, id: 'demo-link' }, L('Open isolated demo ↗', '開啟獨立示範 ↗')))))));
}

function routeActions() {
  if (S.route === 'accounts') return [btn([icon('refresh'), L('Refresh all', '全部更新')], () => startBulkRefresh('manual'), { id: 'refresh-all', class: 'primary', disabled: S.bulkBusy || S.loading, title: L('Refresh usage, subscription and chat history settings. No model calls.', '更新帳戶用量、訂閱和對話記錄設定，不會呼叫模型。') }), signInControls()];
  if (S.route === 'keys') return btn([icon('plus'), L('Create key', '建立金鑰')], createKey, { id: 'create-key', class: 'primary' });
  if (S.route === 'requests') return btn([icon('download'), t('export')], () => exportRequests(), { id: 'export-requests', disabled: !S.overview });
  if (S.route === 'prefix-cache') return btn([icon('refresh'), t('refresh')], () => refresh(), { id: 'refresh-prefix-cache', disabled: S.loading || S.prefixCacheBusy });
  return null;
}

function desktopNavigation() {
  return el('nav', { class: 'daily-nav', 'aria-label': L('Main navigation', '主要導覽') }, ['accounts', 'keys', 'settings'].map(navLink));
}
function hasSignedInAccountOrActivity() {
  const accounts = Array.isArray(S.accounts) ? S.accounts : Array.isArray(S.overview?.accounts) ? S.overview.accounts : [];
  const hasSignedIn = accounts.some(a => a && (a.status === 'ready' || a.authenticationStatus === 'ready' || a.authenticationStatus === 'signed_in'));
  const totalReq = S.overview?.metrics?.totalRequests;
  const hasActivity = (typeof totalReq === 'number' && totalReq > 0) || (Array.isArray(S.overview?.requests) && S.overview.requests.length > 0);
  return hasSignedIn || hasActivity;
}
function shouldShowStarPrompt() {
  return !DEMO && !S.starPromptDismissed && Boolean(S.overview) && hasSignedInAccountOrActivity();
}
function dismissStarPrompt() {
  if (S.starPromptDismissed) return;
  const bannerFocused = Boolean($('star-prompt-banner')?.contains(document.activeElement));
  S.starPromptDismissed = true;
  savePref('gemini_star_prompt_dismissed', '1');
  render();
  if (bannerFocused) ($('page-title') || $('topbar-github-star'))?.focus({ preventScroll: true });
}
function githubMark() {
  return svg('svg', { class: 'topbar-github-mark', viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': true },
    svg('path', { d: 'M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.57.1.78-.25.78-.55 0-.27-.01-1.15-.02-2.09-3.2.7-3.88-1.36-3.88-1.36-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11.04 11.04 0 0 1 5.79 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.41-2.69 5.39-5.26 5.67.42.36.79 1.07.79 2.16 0 1.56-.01 2.82-.01 3.2 0 .31.21.66.79.55A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z' }));
}
function topbarStarControl() {
  return el('a', {
    id: 'topbar-github-star',
    class: 'button topbar-github',
    href: GITHUB_REPO_URL,
    target: '_blank',
    rel: 'noopener noreferrer',
    title: L('GitHub repository · Star Gemini App2API', 'GitHub 專案頁 · 點 Star 支持 Gemini App2API', 'GitHub 仓库 · 点 Star 支持 Gemini App2API'),
    'aria-label': L('GitHub repository · Star Gemini App2API', 'GitHub 專案頁 · 點 Star 支持 Gemini App2API', 'GitHub 仓库 · 点 Star 支持 Gemini App2API'),
    onClick: () => { if (!S.starPromptDismissed) dismissStarPrompt(); },
  }, githubMark(), el('span', { class: 'topbar-github-label' }, 'GitHub'), el('span', { class: 'topbar-github-star', 'aria-hidden': true }, icon('star')));
}
function starPromptBanner() {
  if (!shouldShowStarPrompt()) return null;
  return el('aside', {
    id: 'star-prompt-banner',
    class: 'star-prompt-banner',
    'aria-label': L('Support Gemini App2API on GitHub', '在 GitHub 支持 Gemini App2API', '在 GitHub 支持 Gemini App2API'),
  },
    el('div', { class: 'star-prompt-copy' },
      el('span', { class: 'star-prompt-icon', 'aria-hidden': true }, icon('star')),
      el('span', {}, L(
        'Finding Gemini App2API useful? A GitHub star helps more developers discover the project.',
        '覺得 Gemini App2API 好用？歡迎前往 GitHub 點 Star，幫助更多人發現此開源專案。',
        '觉得 Gemini App2API 好用？去 GitHub 点个 Star，帮助更多开发者发现这个开源项目。',
      )),
    ),
    el('div', { class: 'star-prompt-actions' },
      el('a', {
        id: 'star-prompt-cta',
        class: 'button compact star-prompt-cta',
        href: GITHUB_REPO_URL,
        target: '_blank',
        rel: 'noopener noreferrer',
        onClick: dismissStarPrompt,
      }, icon('star'), el('span', {}, L('Star on GitHub ↗', '前往 GitHub 點 Star ↗', '去 GitHub 点 Star ↗'))),
      btn(icon('close'), dismissStarPrompt, {
        id: 'star-prompt-dismiss',
        class: 'icon-button compact quiet',
        'aria-label': L('Dismiss GitHub star reminder', '關閉 GitHub Star 提示', '关闭 GitHub Star 提示'),
        title: t('close'),
      }),
    ),
  );
}

function render() {
  const savedFocus = captureFocus(); applyPreferences();
  if (!S.authenticated) { closeAccountDrawer(false); renderLogin(); restoreFocus(savedFocus); return; }
  const exitDemo = new URL(location.href); exitDemo.searchParams.delete('demo');
  const base = gatewayBaseUrl();
  const moreRoutes = ['models', 'prefix-cache', 'playground'];
  const moreActive = moreRoutes.includes(S.route);
  const shortcutLink = route => link(route, [icon(route), t(route)], {
    id: `shortcut-${route}`,
    'data-route': route,
    'aria-current': S.route === route ? 'page' : null,
    class: `button topbar-shortcut quiet${S.route === route ? ' is-active' : ''}`,
  });
  const navMore = el('details', { id: 'nav-more', class: 'nav-more' },
    el('summary', { id: 'nav-more-btn', class: `button quiet compact nav-more-btn${moreActive ? ' is-active' : ''}`, 'aria-label': L('More pages', '更多頁面', '更多页面') }, L('More', '更多', '更多')),
    el('div', { id: 'topbar-more-menu', class: 'nav-more-menu' },
      moreRoutes.map(r => link(r, [icon(r), el('span', {}, t(r))], {
        'data-more-route': r,
        'aria-current': S.route === r ? 'page' : null,
        onClick: () => { const d = $('nav-more'); if (d) d.open = false; },
      }))));
  const topbar = el('header', { class: 'topbar' }, brand(true), desktopNavigation(), el('div', { class: 'toolbar' },
    el('div', { class: 'endpoint-pill', id: 'topbar-endpoint' }, el('span', { class: 'live-dot', 'aria-hidden': true }), mono(base), btn(t('copy'), () => copy(base), { class: 'compact quiet', 'aria-label': L('Copy gateway Base URL', '複製閘道 Base URL') })),
    moreRoutes.map(shortcutLink),
    navMore,
    topbarStarControl(),
    preferenceControls(),
    S.authRequired && !STATIC_DEMO && btn(icon('logout'), logout, { id: 'logout', class: 'icon-button quiet', 'aria-label': t('logout') })),
    settingsDirty() && S.route !== 'settings' && link('settings', L('Unsaved settings draft', '有未儲存設定草稿'), { class: 'draft-indicator', id: 'settings-draft-indicator' }));
  const demoExitLink = STATIC_DEMO
    ? el('a', { id: 'demo-self-host', href: `${GITHUB_REPO_URL}#quick-start`, target: '_blank', rel: 'noopener noreferrer' }, L('Self-host on GitHub ↗', '前往 GitHub 自架部署 ↗', '前往 GitHub 自托管部署 ↗'))
    : el('a', { href: exitDemo.href }, L('Exit demo ↗', '離開示範 ↗'));
  const demoBanner = DEMO && el('div', { class: 'demo-banner', id: 'demo-banner' }, badge(L('DEMO', '示範')), el('span', {}, L('Synthetic data · simulated refresh · no provider traffic.', '合成資料 · 模擬更新 · 不會連接供應商。')), el('label', { for: 'demo-scenario', class: 'demo-scenario row' }, L('Scenario', '情境'), select('demo-scenario', [['sample', L('Sample activity', '活動樣本')], ['empty', L('Empty workspace', '空白工作區')], ['auth', L('Account errors', '帳戶錯誤')], ['quota', L('Quota fixture', '配額範例')], ['failure', L('API error fixture', 'API 錯誤範例')]], S.demoScenario, setDemoScenario)), demoExitLink);
  const main = el('main', { id: 'main', class: 'main', tabindex: '-1' }, el('div', { class: 'page-heading' }, el('div', {}, el('h1', { id: 'page-title', tabindex: '-1' }, t(S.route)), el('p', {}, descriptions[S.route]())), el('div', { class: 'actions' }, routeActions())),
    el('div', { id: 'page-error', hidden: !S.error, role: 'alert', class: 'notice rose page-error' }, el('span', {}, S.error), btn(t('retry'), () => refresh())),
    starPromptBanner(),
    updateNotice(),
    el('div', { id: 'page-content', 'data-page': S.route, 'aria-busy': String(S.loading) }, renderPage()));
  $('app').replaceChildren(el('div', { class: 'shell' }, el('div', { class: 'workspace' }, topbar, demoBanner, main)));
  renderAccountDrawer();
  restoreFocus(savedFocus);
  restoreDisplacedAccountFocus(savedFocus);
  keepDrawerFocus(savedFocus);
}
function renderPage() {
  if (!S.overview) return S.loading ? el('div', { class: 'panel loading' }, brandMark(), t('loading')) : el('div', { class: 'panel' }, empty(L('No gateway snapshot', '尚無閘道資料'), L('Refresh to load the admin API. No demo data is shown in real mode.', '請重新整理以讀取管理 API。真實模式不會顯示示範資料。')));
  const pages = { overview: overviewPage, accounts: accountsPage, sessions: sessionsPage, requests: requestsPage, models: modelsPage, playground: playgroundPage, keys: keysPage, 'prefix-cache': prefixCachePage, settings: settingsPage };
  const animate = S.enterRoute; S.enterRoute = false;
  return el('div', { class: `stack${animate ? ' content-enter' : ''}` }, pages[S.route]());
}
function updateContent() { const saved = captureFocus(); const container = $('page-content'); if (container) container.replaceChildren(renderPage()); renderAccountDrawer(); restoreFocus(saved); restoreDisplacedAccountFocus(saved); keepDrawerFocus(saved); }

function scheduleRefresh() { clearInterval(S.timer); S.timer = S.authenticated ? setInterval(maybeAutoRefresh, 15000) : null; }
function canAutoRefresh() {
  return S.auto && S.authenticated && S.accounts !== null && !document.hidden && !S.bulkBusy && !S.loading && !S.actionBusy && !S.prefixCacheBusy && !S.settingsBusy && !settingsDirty() && !$('action-dialog').open && !S.testBusy && ![...modelTests.values()].some(r => r.status === 'busy') && !quotaPending.size && !subscriptionPending.size && !document.activeElement?.matches('textarea,input:not([type="checkbox"]):not([type="radio"]),select:not(#account-status):not(#account-test-model):not(#account-sort)');
}
function maybeAutoRefresh() {
  if (canAutoRefresh() && Date.now() >= S.nextAuto) void startBulkRefresh('auto');
  if (updates.auto && S.authenticated && !document.hidden && Date.now() >= updates.next) void checkVersion(false);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) maybeAutoRefresh(); });

async function refresh() {
  if (!S.authenticated) return;
  if (S.loading) { S.refreshQueued = true; return; }
  S.refreshQueued = false;
  const epoch = S.epoch; const route = S.route; const lookupEpoch = S.routeEpoch; S.loading = true; S.error = ''; render();
  try {
    const overview = await api('/overview');
    if (!overview || !Array.isArray(overview.accounts) || !Array.isArray(overview.requests) || !overview.metrics) throw { code: 'INVALID_RESPONSE' };
    if (epoch !== S.epoch || !S.authenticated) return;
    S.overview = overview; S.accounts = S.keyAccounts = overview.accounts; S.lastLoaded = new Date().toISOString();
    if (!S.settings) S.settings = overview.settings;
    if (route === 'accounts') { const result = await api('/accounts'); if (!Array.isArray(result.accounts)) throw { code: 'INVALID_RESPONSE' }; if (epoch === S.epoch) S.accounts = S.keyAccounts = result.accounts; }
    if (DEMO && epoch === S.epoch) hooks.syncDemoPrivacy(S.accounts);
    if (route === 'keys') {
      const result = await api('/keys'); if (!Array.isArray(result.keys)) throw { code: 'INVALID_RESPONSE' }; if (epoch === S.epoch) S.keys = result.keys;
      if (epoch === S.epoch) S.keyAccounts = null;
      try { const pool = await api('/accounts'); if (!Array.isArray(pool.accounts)) throw { code: 'INVALID_RESPONSE' }; if (epoch === S.epoch) S.accounts = S.keyAccounts = pool.accounts; }
      catch (error) { if (epoch === S.epoch && S.authenticated) { S.keyAccounts = null; S.error = L('The account list could not be loaded, so key access cannot be changed. ', '無法讀取帳戶清單，因此不能變更金鑰的帳戶存取。', '无法加载账户列表，因此不能更改密钥的账户访问。') + safeError(error); } }
    }
    if (route === 'prefix-cache') { const result = await api('/prefix-cache'); if (!result || typeof result !== 'object' || !Array.isArray(result.accounts)) throw { code: 'INVALID_RESPONSE' }; if (epoch === S.epoch) { S.prefixCache = result; S.prefixCacheError = ''; } }
    if (route === 'settings') { const result = await api('/settings'); if (!editableSettings.every(key => key in result)) throw { code: 'INVALID_RESPONSE' }; if (epoch === S.epoch) S.settings = result; }
  } catch (error) { if (epoch === S.epoch && S.authenticated) { S.keyAccounts = null; S.error = safeError(error); } }
  finally {
    if (epoch === S.epoch) {
      S.loading = false;
      const queued = S.refreshQueued || route !== S.route || lookupEpoch !== S.routeEpoch;
      if (!queued && route === 'accounts' && !S.error) S.pendingAccountLookup = '';
      render();
      focusRouteTarget();
      scheduleRefresh();
      if (queued) refresh();
      else {
        maybeAutoRefresh();
        if (S.route === 'accounts' && canAutoRefresh()) void scanAccountStatus('auto');
      }
    }
  }
}
async function logout() {
  confirmDialog(L('Sign out of this workspace?', '登出此工作區？'), L('Your admin session will end. Gateway requests and API keys are unaffected.', '管理員登入階段將結束，閘道請求及 API 金鑰不受影響。'), L('Admin session', '管理員登入階段'), async () => {
    await api('/logout', { method: 'POST' }); expireSession(); S.loginError = ''; render();
  }, t('logout'));
}

function applyRouteFromHash() {
  S.routeEpoch++;
  const { route, params } = readRouteHash(), clean = key => (params.get(key) || '').slice(0, 180);
  const account = route === 'accounts' ? clean('account') : '';
  const model = account ? clean('model') : '';
  if (route !== 'keys') revealedKeys.clear();
  if (route !== 'accounts' || !account) closeAccountDrawer(false);
  S.route = route; S.pendingAccountLookup = account; S.deepLink = { account, model, session: clean('session'), diagnostics: clean('diagnostics'), capabilities: clean('capabilities') };
  if (S.deepLink.account) {
    S.accountQuery = ''; S.accountStatus = ''; S.accountAttention = false; S.accountCategory = ''; S.accountQuickFilter = ''; S.accountPlan = '';
    S.selectedAccountId = S.deepLink.account;
    S.drawerReturnFocus = { selector: `[data-action="open-drawer"][data-id="${CSS.escape(S.deepLink.account)}"]`, inDrawer: false };
  }
  if (S.deepLink.session) S.sessionQuery = S.deepLink.session;
  if (S.deepLink.capabilities === '1') { S.capabilitiesOpen = true; S.folds['capabilities-details'] = true; }
  if (S.deepLink.diagnostics === '1') { S.folds.advanced = true; $('advanced')?.setAttribute('open', ''); if (S.diagnostics) S.diagnosticsOpen = true; }
  S.enterRoute = true; S.pendingRouteFocus = true;
}
function focusRouteTarget() {
  if (!S.pendingRouteFocus || $('action-dialog')?.open) return;
  if (S.route === 'accounts' && S.deepLink.account && !(S.accounts || []).some(a => a.id === S.deepLink.account) && (S.accounts === null || S.loading || S.pendingAccountLookup === S.deepLink.account)) {
    if (S.error && !S.loading && (!document.activeElement || document.activeElement === document.body)) {
      ($('page-title') || $('main'))?.focus({ preventScroll: true });
    }
    return;
  }
  let target = $('page-title');
  if (S.route === 'accounts' && S.deepLink.account) {
    const account = (S.accounts || []).find(a => a.id === S.deepLink.account);
    if (account) {
      S.selectedAccountId = account.id;
      clearAccountCardSelection();
      document.querySelector(`[data-account-card="${CSS.escape(account.id)}"]`)?.classList?.add('is-selected');
      document.querySelector(`.account-drawer-trigger[data-id="${CSS.escape(account.id)}"]`)?.setAttribute('aria-expanded', 'true');
      renderAccountDrawer();
      target = S.deepLink.model && (S.overview?.models || []).includes(S.deepLink.model)
        ? $(`account-models-${account.id}`)
        : $('account-drawer');
    }
  } else if (S.route === 'sessions' && S.deepLink.session) target = $('session-results');
  else if (S.route === 'settings' && S.deepLink.diagnostics === '1') target = $('load-diagnostics');
  else if (S.route === 'models' && S.deepLink.capabilities === '1') target = document.querySelector('#capabilities-details > summary');
  if (!target) target = $('page-title');
  if (!target) return;
  S.pendingRouteFocus = false; target.focus({ preventScroll: true }); target.scrollIntoView({ block: 'nearest', behavior: 'auto' }); ensureVisibleInDrawer(target);
}
function goto(route, params = {}) { const next = routeHash(route, params); if (location.hash === next) { applyRouteFromHash(); render(); focusRouteTarget(); refresh(); } else location.hash = next.slice(1); }
window.addEventListener('hashchange', () => { if (!S.authenticated) return; applyRouteFromHash(); render(); focusRouteTarget(); refresh(); });
window.addEventListener('beforeunload', event => { if (S.authenticated && settingsDirty()) { event.preventDefault(); event.returnValue = ''; } });
document.addEventListener('click', event => { const more = $('nav-more'); if (more?.open && !more.contains(event.target)) more.open = false; });
document.addEventListener('keydown', event => { if (event.key === 'Escape') { const more = $('nav-more'); if (more?.open) { more.open = false; $('nav-more-btn')?.focus({ preventScroll: true }); } } });

function signInControls() {
  const pending = Boolean(OAuth.attempt);
  return el('div', { class: 'sign-in-controls' },
    el('label', { for: 'login-accept-terms', class: 'terms-consent' }, el('input', { id: 'login-accept-terms', type: 'checkbox', role: 'switch', checked: S.loginAcceptTerms, disabled: pending, 'aria-describedby': 'login-terms-tooltip', onChange: event => { S.loginAcceptTerms = event.target.checked; } }), L('Accept Gemini ToS', '接受 Gemini 條款')),
    el('span', { class: 'terms-tooltip', onMouseleave: event => delete event.currentTarget.dataset.dismissed }, btn('?', event => { delete event.currentTarget.parentElement.dataset.dismissed; event.currentTarget.focus({ preventScroll: true }); }, { class: 'terms-help', 'aria-label': L('About Gemini terms consent', '關於 Gemini 條款同意'), 'aria-describedby': 'login-terms-tooltip', onFocus: event => delete event.currentTarget.parentElement.dataset.dismissed, onKeydown: event => { if (event.key === 'Escape') { event.stopPropagation(); event.currentTarget.parentElement.dataset.dismissed = 'true'; event.currentTarget.blur(); } } }), el('span', { id: 'login-terms-tooltip', role: 'tooltip' }, L('Gemini requires accepted terms before use. Off: sign in only; this gateway will not accept for you. You can accept in the official Gemini App instead.', '未接受 Gemini 條款就無法使用。關閉：只登入，閘道不會代你接受。你亦可自行開啟官方 Gemini App 接受。'))),
    btn([icon('plus'), L('Google sign-in', 'Google 登入')], addAccount, { id: 'add-account', disabled: pending }),
    btn(L('Custom OAuth client', '自訂 OAuth 用戶端', '自定义 OAuth 客户端'), addAccountWithClient, { id: 'add-account-client', class: 'compact', disabled: pending, title: L('Use for accounts that Google restricts to a specific OAuth client.', '適用於被 Google 限制只允許特定 OAuth 用戶端的帳戶。', '适用于被 Google 限制只允许特定 OAuth 客户端的账号。') }));
}

// OAuth is user-initiated only. Never read a popup's Google page, URL or credentials.
const OAUTH_MAX_WAIT_MS = 10 * 60 * 1000;
const OAUTH_POLL_MS = 1000;
function closeOAuthPopup(attempt) { try { if (attempt.popup && !attempt.popup.closed) attempt.popup.close(); } catch { /* Only our retained popup reference is touched. */ } }
async function deleteOAuthFlow(attempt) {
  if (!attempt.flowId || attempt.deleted || !S.authenticated || attempt.epoch !== S.epoch) return;
  attempt.deleted = true;
  const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), 10000);
  try { await api(`/accounts/login/${encodeURIComponent(attempt.flowId)}`, { method: 'DELETE', signal: controller.signal }); }
  catch (error) { if (S.authenticated && attempt.epoch === S.epoch) toast(L('Could not confirm sign-in cancellation on the server. The flow will expire. ', '未能確認伺服器已取消登入，流程將會到期。 ') + safeError(error)); }
  finally { clearTimeout(timeout); }
}
function setOAuthControlsDisabled(disabled) {
  const button = $('add-account'); if (button) button.disabled = disabled;
  const consent = $('login-accept-terms'); if (consent) consent.disabled = disabled;
  document.querySelectorAll('[data-action="reconnect-account"]').forEach(node => { node.disabled = disabled; });
}
function stopOAuth(attempt, cancelRemote = true, closeTab = true) {
  if (!attempt.stopped) {
    attempt.stopped = true; clearTimeout(attempt.pollTimer); clearTimeout(attempt.deadlineTimer);
    attempt.pollController?.abort(); if (closeTab) closeOAuthPopup(attempt); attempt.fallback?.removeAttribute('href');
    attempt.callbackController?.abort(); disableOAuthCallbackControls(attempt, true);
    if (OAuth.attempt === attempt) OAuth.attempt = null;
    S.loginAcceptTerms = false; const consent = $('login-accept-terms'); if (consent) consent.checked = false;
    setOAuthControlsDisabled(false);
  }
  if (cancelRemote) void deleteOAuthFlow(attempt);
}
function oauthFailure(attempt, code, detail = '', evidence = null) {
  if (attempt.stopped || attempt.epoch !== S.epoch || !S.authenticated) return;
  const isTerms = typeof code === 'string' && code.startsWith('TOS_');
  stopOAuth(attempt, true, !isTerms);
  const description = typeof code === 'string' && code.startsWith('TOS_') ? L('Google sign-in succeeded, but Gemini terms did not complete. The signed-in account is retained; the error below is not treated as acceptance.', 'Google 已登入，但 Gemini 條款處理未完成。已保留登入帳戶；以下錯誤不會當作已接受條款。') : code === 'OAUTH_ACCOUNT_MISMATCH' ? L('The Google account you signed into did not match the selected account. No changes were saved.', '您登入的 Google 帳戶與所選目標不相符，未儲存任何變更。', '你登录的 Google 账号与所选目标不符，未保存任何更改。') : code === 'OAUTH_EXPIRED' ? L('Google sign-in expired before completion. Start again when you are ready.', 'Google 登入尚未完成便已到期。準備好後請重新開始。') : code === 'OAUTH_CANCELLED' ? L('Google sign-in was cancelled.', 'Google 登入已取消。') : L('Google sign-in did not complete.', 'Google 登入未完成。');
  openDialog(isTerms ? L('Google signed in · Gemini terms incomplete', 'Google 已登入 · Gemini 條款未完成') : L('Google sign-in unsuccessful', 'Google 登入未成功'), description, el('div', { class: 'form-stack' }, notice(isTerms ? L('Gemini terms step failed; Google sign-in is retained. ', 'Gemini 條款步驟失敗，已保留 Google 登入。 ') + `(${code})` : detail || safeError({ code }), 'rose', { id: 'oauth-error', role: 'alert' }), termsEvidenceView(evidence), isTerms ? btn(L('Return to accounts to accept terms or use the official App', '返回帳戶接受條款，或使用官方 App'), () => { closeDialog(); goto('accounts'); }, { id: 'oauth-terms-accounts' }) : btn(L('Try Google sign-in again', '重新嘗試 Google 登入'), addAccount, { id: 'oauth-retry', class: 'primary', ...(attempt.targetAccountId ? { 'data-target-account-id': attempt.targetAccountId } : {}) })), null);
}
function setOAuthCallbackFeedback(attempt, message = '', tone = 'rose') {
  if (!attempt.callbackFeedback) return;
  attempt.callbackFeedback.replaceChildren();
  if (!message) { attempt.callbackFeedback.hidden = true; return; }
  attempt.callbackFeedback.hidden = false;
  attempt.callbackFeedback.append(notice(message, tone, { role: tone === 'rose' ? 'alert' : 'status' }));
}
function disableOAuthCallbackControls(attempt, clearInput = false) {
  if (attempt.callbackInput) {
    if (clearInput) attempt.callbackInput.value = '';
    attempt.callbackInput.disabled = true;
  }
  if (attempt.callbackSubmit) attempt.callbackSubmit.disabled = true;
}
async function submitOAuthCallback(attempt) {
  if (attempt.stopped || attempt.epoch !== S.epoch || !S.authenticated || !attempt.flowId || attempt.callbackBusy) return;
  const raw = attempt.callbackInput?.value?.trim() || '';
  if (!raw || raw.length > 4096) {
    setOAuthCallbackFeedback(attempt, safeError({ code: 'INVALID_CALLBACK_URL' }), 'rose');
    attempt.callbackInput?.focus();
    return;
  }
  attempt.callbackBusy = true;
  disableOAuthCallbackControls(attempt, false);
  setOAuthCallbackFeedback(attempt, L('Submitting callback URL…', '正在提交回呼網址…', '正在提交回调网址…'), 'violet');
  const controller = new AbortController();
  attempt.callbackController = controller;
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    await api(`/accounts/login/${encodeURIComponent(attempt.flowId)}/callback`, { method: 'POST', data: { callbackUrl: raw }, signal: controller.signal });
    if (attempt.stopped || attempt.epoch !== S.epoch) return;
    disableOAuthCallbackControls(attempt, true);
    setOAuthCallbackFeedback(attempt, L('Callback submitted. Verifying Google account…', '已提交回呼網址，正在驗證 Google 帳戶…', '已提交回调网址，正在验证 Google 账号…'), 'teal');
    clearTimeout(attempt.pollTimer);
    if (!attempt.pollController) void pollOAuth(attempt);
  } catch (error) {
    if (attempt.stopped || attempt.epoch !== S.epoch) return;
    const code = error?.name === 'AbortError' ? 'OAUTH_CALLBACK_TIMEOUT' : (error?.code || 'REQUEST_FAILED');
    if (code === 'INVALID_CALLBACK_URL' || code === 'INVALID_LOGIN_STATE' || code === 'REQUEST_TOO_LARGE') {
      if (attempt.callbackInput) attempt.callbackInput.disabled = false;
      if (attempt.callbackSubmit) attempt.callbackSubmit.disabled = false;
      setOAuthCallbackFeedback(attempt, safeError(error), 'rose');
      attempt.callbackInput?.focus();
      return;
    }
    if (code === 'LOGIN_ALREADY_USED' || code === 'OAUTH_FLOW_NOT_PENDING' || code === 'OAUTH_CALLBACK_TIMEOUT' || code === 'NETWORK_ERROR') {
      const keepEditable = code === 'OAUTH_CALLBACK_TIMEOUT' || code === 'NETWORK_ERROR';
      if (keepEditable) {
        if (attempt.callbackInput) attempt.callbackInput.disabled = false;
        if (attempt.callbackSubmit) attempt.callbackSubmit.disabled = false;
      } else {
        disableOAuthCallbackControls(attempt, true);
      }
      const message = code === 'OAUTH_CALLBACK_TIMEOUT'
        ? L('Callback submission timed out. Waiting for status check; you may retry if sign-in is still pending.', '回呼提交逾時，正在等候狀態檢查；如登入仍在進行可再重試。', '回调提交超时，正在等待状态检查；如登录仍在进行可再重试。')
        : safeError({ code, status: error?.status });
      setOAuthCallbackFeedback(attempt, message, 'amber');
      if (!keepEditable) {
        clearTimeout(attempt.pollTimer);
        if (!attempt.pollController) void pollOAuth(attempt);
      }
      return;
    }
    disableOAuthCallbackControls(attempt, true);
    setOAuthCallbackFeedback(attempt, safeError({ code, status: error?.status }), 'rose');
    clearTimeout(attempt.pollTimer);
    if (!attempt.pollController) void pollOAuth(attempt);
  } finally {
    clearTimeout(timeout);
    if (attempt.callbackController === controller) attempt.callbackController = null;
    attempt.callbackBusy = false;
  }
}
function oauthWaiting(attempt) {
  const state = el('p', { id: 'oauth-state', role: 'status', 'aria-live': 'polite', class: 'help' }, L('Preparing Google sign-in…', '正在準備 Google 登入…'));
  const callbackInput = el('input', {
    id: 'oauth-callback-url',
    type: 'text',
    autocomplete: 'off',
    spellcheck: 'false',
    disabled: true,
    placeholder: 'http://localhost:18765/?state=...&code=...',
    'aria-label': L('OAuth callback URL', 'OAuth 回呼網址', 'OAuth 回调网址'),
    onkeydown: event => { if (event.key === 'Enter') { event.preventDefault(); void submitOAuthCallback(attempt); } },
  });
  const callbackSubmit = btn(L('Submit callback', '提交回呼', '提交回调'), () => { void submitOAuthCallback(attempt); }, { id: 'oauth-callback-submit', type: 'button', disabled: true });
  const callbackFeedback = el('div', { id: 'oauth-callback-feedback', hidden: true });
  const manualCallback = el('details', { id: 'oauth-manual-callback', class: 'oauth-manual-callback' },
    el('summary', {}, L('Remote browser? Paste callback URL manually', '遠端存取？手動貼上回呼網址', '远程访问？手动粘贴回调网址')),
    el('div', { class: 'form-stack oauth-manual-body' },
      el('p', { class: 'help' }, L('If you opened Admin UI from another device, finish Google sign-in until the browser cannot reach localhost, then copy the full address bar URL (or ?state=...&code=...) and paste it here.', '如從另一部裝置開啟管理介面，完成 Google 登入後瀏覽器會無法連線至 localhost；請複製網址列的完整網址（或 ?state=...&code=...）並貼上到此處。', '如从另一台设备打开管理界面，完成 Google 登录后浏览器会无法连接到 localhost；请复制地址栏的完整网址（或 ?state=...&code=...）并粘贴到此处。')),
      el('div', { class: 'oauth-callback-row' }, callbackInput, callbackSubmit),
      callbackFeedback));
  const details = el('div', { id: 'oauth-waiting', class: 'form-stack' }, state, manualCallback);
  const targetLabel = attempt.targetAccountId ? accountName(attempt.targetAccountId) : '';
  const waitDesc = targetLabel
    ? L(`Complete Google sign-in with ${targetLabel} in the new tab to reconnect this account. Signing in with a different Google account will be rejected without changing any account.`, `請在新分頁使用 ${targetLabel} 完成 Google 登入以重新連接此帳戶；若登入其他 Google 帳戶會被拒絕，不會改動任何帳戶。`, `请在新标签页使用 ${targetLabel} 完成 Google 登录以重新连接此账号；若登录其他 Google 账号会被拒绝，不会改动任何账号。`)
    : attempt.acceptTerms
      ? L('Complete Google sign-in and MFA in the new tab. You chose to accept Gemini main-service terms afterwards. No model request is sent.', '請在新分頁完成 Google 登入及多重驗證。你已選擇登入後接受 Gemini 主服務條款，不會發送模型請求。')
      : L('Complete Google sign-in and MFA in the new tab. Sign-in only: Gemini terms will not be accepted for you. Accept them from the account card or official Gemini App before use.', '請在新分頁完成 Google 登入及多重驗證。今次只登入，不會代你接受 Gemini 條款；使用前請於帳戶卡或官方 Gemini App 接受。');
  openDialog(targetLabel ? L('Waiting to reconnect account', '正在等候重新登入帳戶', '正在等待重新登录账号') : L('Waiting for Google sign-in', '正在等候 Google 登入'), waitDesc, details, null);
  $('dialog-cancel').textContent = L('Cancel sign-in', '取消登入');
  D.cleanup = () => stopOAuth(attempt);
  attempt.state = state; attempt.details = details; attempt.callbackInput = callbackInput; attempt.callbackSubmit = callbackSubmit; attempt.callbackFeedback = callbackFeedback;
}
async function pollOAuth(attempt) {
  if (attempt.stopped || attempt.epoch !== S.epoch) return;
  if (Date.now() >= attempt.deadline || attempt.polls++ >= 600) { oauthFailure(attempt, 'OAUTH_EXPIRED'); return; }
  const controller = new AbortController(); attempt.pollController = controller;
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const result = await api(`/accounts/login/${encodeURIComponent(attempt.flowId)}`, { signal: controller.signal });
    if (attempt.stopped || attempt.epoch !== S.epoch) return;
    if (result.status === 'completed') {
      stopOAuth(attempt, false); D.cleanup = null; closeDialog();
      S.accountQuery = ''; S.accountStatus = ''; S.accountAttention = false; S.accountCategory = ''; S.accountQuickFilter = ''; S.accountPlan = '';
      const accepted = attempt.acceptTerms && result.termsStatus === 'accepted';
      S.accountNotice = accepted ? L('Google sign-in and Gemini terms completed. Use Test to check a model.', 'Google 登入及 Gemini 條款處理已完成。可按 Test 檢查模型。') : L('Google sign-in completed. No terms acceptance was requested. Check the account terms status before use.', 'Google 登入已完成，今次未要求接受條款。使用前請查看帳戶條款狀態。');
      toast(accepted ? L('Sign-in and Gemini terms completed.', '登入及 Gemini 條款處理已完成。') : L('Google sign-in completed.', 'Google 登入已完成。')); await refresh(); if (S.route !== 'accounts') goto('accounts'); return;
    }
    if (result.status === 'failed') {
      if (result.errorCode?.startsWith('TOS_')) await refresh();
      const failedCode = result.errorCode || 'OAUTH_FAILED';
      const upstream = Number.isSafeInteger(result.upstreamHttpStatus) && result.upstreamHttpStatus >= 100 && result.upstreamHttpStatus <= 599 ? result.upstreamHttpStatus : null;
      const detail = !failedCode.startsWith('TOS_') && upstream !== null ? `${safeError({ code: failedCode })} · Google HTTP ${upstream}` : '';
      oauthFailure(attempt, failedCode, detail, result.termsEvidence);
      return;
    }
    if (result.status === 'cancelled') { oauthFailure(attempt, 'OAUTH_CANCELLED'); return; }
    if (result.status !== 'pending') throw { code: 'INVALID_RESPONSE' };
    if (result.expiresAt) {
      const expires = new Date(result.expiresAt).getTime();
      if (!Number.isFinite(expires)) throw { code: 'INVALID_RESPONSE' };
      attempt.deadline = Math.min(attempt.deadline, expires);
    }
    if (Date.now() >= attempt.deadline) { oauthFailure(attempt, 'OAUTH_EXPIRED'); return; }
    if (result.phase === 'terms') disableOAuthCallbackControls(attempt, true);
    attempt.state.textContent = result.phase === 'terms' && attempt.acceptTerms ? L('Accepting Gemini terms with your consent…', '正在依您的同意接受 Gemini 條款…') : L('Waiting for Google sign-in…', '正在等候 Google 登入…');
    attempt.pollTimer = setTimeout(() => pollOAuth(attempt), OAUTH_POLL_MS);
  } catch (error) { if (!attempt.stopped && attempt.epoch === S.epoch) oauthFailure(attempt, error.name === 'AbortError' ? 'OAUTH_STATUS_TIMEOUT' : error.code, safeError(error)); }
  finally { clearTimeout(timeout); if (attempt.pollController === controller) attempt.pollController = null; }
}
const OAUTH_CLIENT_KEY = 'oauthClientOverride';
function addAccountWithClient(event) {
  if (!event?.isTrusted || !S.authenticated || OAuth.attempt) return;
  if (DEMO) { openDialog(L('Demo custom client sign-in', '示範自訂用戶端登入'), L('Demo only: no request is sent.', '僅為示範：不會發送請求。'), notice(L('No account was added.', '沒有新增帳戶。'), 'amber'), null); return; }
  const clientId = el('input', { id: 'dialog-client-id', required: true, maxlength: '255', autocomplete: 'off', placeholder: '…apps.googleusercontent.com' });
  const clientSecret = el('input', { id: 'dialog-client-secret', required: true, type: 'password', maxlength: '255', autocomplete: 'off' });
  openDialog(
    L('Sign in with a custom OAuth client', '使用自訂 OAuth 用戶端登入', '使用自定义 OAuth 客户端登录'),
    L('Some Google accounts are restricted to one OAuth client and reject any other at the token exchange (403 Account Restricted). Enter that client here; it is stored on this gateway and used only for this account.', '部分 Google 帳戶被限制只允許某個 OAuth 用戶端，其他用戶端會在換取權杖時被拒（403 Account Restricted）。請在此輸入該用戶端；它只會儲存在本閘道並用於此帳戶。', '部分 Google 账号被限制只允许某个 OAuth 客户端，其他客户端在换取令牌时会被拒绝（403 Account Restricted）。请在此输入该客户端；它只会保存在本网关并用于此账号。'),
    el('div', { class: 'form-stack' },
      el('label', {}, L('OAuth client ID', 'OAuth 用戶端 ID', 'OAuth 客户端 ID'), clientId),
      el('label', {}, L('OAuth client secret', 'OAuth 用戶端密鑰', 'OAuth 客户端密钥'), clientSecret)),
    async () => {
      const id = clientId.value.trim(), secret = clientSecret.value.trim();
      if (!/^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(id)) { clientId.setCustomValidity(L('Enter a valid OAuth client ID.', '請輸入有效的 OAuth 用戶端 ID。')); clientId.reportValidity(); return false; }
      if (!secret) { clientSecret.setCustomValidity(L('Enter the client secret.', '請輸入用戶端密鑰。')); clientSecret.reportValidity(); return false; }
      sessionStorage.setItem(OAUTH_CLIENT_KEY, JSON.stringify({ clientId: id, clientSecret: secret }));
      closeDialog();
      await startOAuthAttempt({ isTrusted: true, currentTarget: event.currentTarget });
      return false;
    },
    L('Continue to Google sign-in', '繼續前往 Google 登入', '继续前往 Google 登录'));
  clientId.addEventListener('input', () => clientId.setCustomValidity(''));
  clientSecret.addEventListener('input', () => clientSecret.setCustomValidity(''));
  clientId.focus();
}
async function addAccount(event) {
  return startOAuthAttempt(event);
}
async function startOAuthAttempt(event) {
  if (!event?.isTrusted || !S.authenticated || OAuth.attempt) return;
  if (DEMO) {
    openDialog(L('Demo Google sign-in', '示範 Google 登入'), L('Demo only: no tab, network request or account login is started. In real mode Google sign-in opens in a new tab; the account list updates after verified completion.', '僅為示範：不會開啟視窗或分頁、發送網絡請求或啟動帳戶登入。真實模式會在新分頁開啟 Google 登入，驗證完成後帳戶清單會自動更新。'), notice(L('No account was added. No provider was contacted.', '沒有新增帳戶，亦沒有連接供應商。'), 'amber'), null); return;
  }
  // This synchronous call is intentionally before the first await, inside the trusted click handler.
  let popup = null;
  try { popup = window.open('about:blank', '_blank'); } catch { /* No popup/size features: use the browser's normal new-tab behavior. */ }
  const trigger = event.currentTarget;
  const targetAccountId = trigger?.dataset?.action === 'reconnect-account'
    ? (trigger.dataset.id || '')
    : (trigger?.id === 'oauth-retry' ? (trigger.dataset.targetAccountId || '') : '');
  const attempt = { popup, targetAccountId, acceptTerms: !targetAccountId && S.loginAcceptTerms === true, epoch: S.epoch, flowId: '', stopped: false, deleted: false, polls: 0, deadline: Date.now() + OAUTH_MAX_WAIT_MS };
  OAuth.attempt = attempt;
  oauthWaiting(attempt);
  setOAuthControlsDisabled(true);
  attempt.deadlineTimer = setTimeout(() => oauthFailure(attempt, 'OAUTH_EXPIRED'), OAUTH_MAX_WAIT_MS);
  const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    let oauthClient; try { const raw = sessionStorage.getItem(OAUTH_CLIENT_KEY); if (raw) oauthClient = JSON.parse(raw); sessionStorage.removeItem(OAUTH_CLIENT_KEY); } catch { sessionStorage.removeItem(OAUTH_CLIENT_KEY); }
    const flow = await api('/accounts/login', { method: 'POST', data: { acceptTerms: attempt.acceptTerms, ...(attempt.targetAccountId ? { accountId: attempt.targetAccountId } : {}), ...(oauthClient && !attempt.targetAccountId ? { oauthClient } : {}) }, signal: controller.signal });
    if (typeof flow.flowId !== 'string' || !flow.flowId) throw { code: 'INVALID_RESPONSE' };
    attempt.flowId = flow.flowId;
    // Cancel may have happened while POST was in flight: retire the eventual flow without opening Google.
    if (attempt.stopped || attempt.epoch !== S.epoch) { void deleteOAuthFlow(attempt); return; }
    if (attempt.callbackInput) attempt.callbackInput.disabled = false;
    if (attempt.callbackSubmit) attempt.callbackSubmit.disabled = false;
    let url; try { url = new URL(flow.authorizationUrl); } catch { throw { code: 'INVALID_RESPONSE' }; }
    const expires = new Date(flow.expiresAt).getTime();
    if (url.origin !== 'https://accounts.google.com' || url.username || url.password || !Number.isFinite(expires)) throw { code: 'INVALID_RESPONSE' };
    attempt.deadline = Math.min(attempt.deadline, expires);
    if (Date.now() >= attempt.deadline) { oauthFailure(attempt, 'OAUTH_EXPIRED'); return; }
    clearTimeout(attempt.deadlineTimer); attempt.deadlineTimer = setTimeout(() => oauthFailure(attempt, 'OAUTH_EXPIRED'), attempt.deadline - Date.now());
    let navigated = false;
    try { if (popup && !popup.closed) { popup.location.replace(url.href); navigated = true; } } catch { /* Never inspect the Google window; expose a fallback only if navigation failed. */ }
    if (!navigated) {
      attempt.fallback = el('a', { id: 'oauth-open', class: 'button primary', href: url.href, target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer' }, L('Open Google sign-in in a new tab ↗', '在新分頁開啟 Google 登入 ↗'));
      attempt.details.append(notice(L('The sign-in tab could not open. Use this link; completion will still be detected automatically.', '未能開啟登入分頁。請使用此連結，完成後仍會自動偵測。'), 'amber'), attempt.fallback);
    }
    attempt.details.append(el('p', { class: 'help' }, L('Expires ', '到期時間：') + date(attempt.deadline)));
    void pollOAuth(attempt);
  } catch (error) { if (!attempt.stopped && attempt.epoch === S.epoch) oauthFailure(attempt, error.name === 'AbortError' ? 'OAUTH_START_TIMEOUT' : error.code, safeError(error)); }
  finally { clearTimeout(timeout); }
}
function createKey() {
  keyDialog(L('Create an API key', '建立 API 金鑰'), L('Name the client or tool that will use this key (for example: Cursor, Codex CLI, or Open WebUI).', '為使用此金鑰的客戶端或工具命名（例如：Cursor、Codex CLI 或 Open WebUI）。'), null, L('Create key', '建立金鑰'), async (label, allowedAccountIds) => {
    const epoch = S.epoch;
    const data = allowedAccountIds !== undefined ? { label, allowedAccountIds } : { label };
    const result = await api('/keys', { method: 'POST', data });
    if (epoch !== S.epoch || !S.authenticated) return false;
    if (!result.key || !result.id) throw { code: 'INVALID_RESPONSE' };
    const secret = String(result.key);
    const secretNode = el('pre', { id: 'created-key-secret', tabindex: '0', 'aria-label': L('API key secret', 'API 金鑰秘密') }, secret);
    openDialog(L('API key ready', 'API 金鑰已就緒'), L('Copy this key into your client. You can also copy or reveal it anytime from API keys on this gateway; it is not written to browser storage, diagnostics, URLs or examples.', '請複製此金鑰至你的客戶端。你之後亦可隨時在此閘道的「API 金鑰」頁複製或顯示；金鑰不會寫入瀏覽器儲存、診斷、URL 或範例。'), el('div', { class: 'form-stack' }, DEMO && badge(L('SYNTHETIC DEMO KEY · NOT VALID', '合成示範金鑰 · 無效'), 'amber'), el('div', { class: 'dialog-context' }, el('strong', {}, label)), secretNode, btn([icon('copy'), L('Copy API key', '複製 API 金鑰')], () => copy(secret), { id: 'copy-created-key' }), btn(L('Continue to client setup', '前往客戶端設定'), () => { closeDialog(); goto('models'); }, { id: 'continue-key-setup', class: 'primary' })), null);
    D.cleanup = () => { secretNode.textContent = ''; }; toast(L('API key created.', '已建立 API 金鑰。'));
    await refresh(); return false;
  });
}
function keyDialog(title, description, existingKey, submitText, action) {
  const input = el('input', { id: 'dialog-label', value: existingKey?.label || '', maxlength: 80, required: true, autocomplete: 'off' });
  input.addEventListener('input', () => input.setCustomValidity(''));
  const initialIds = Array.isArray(existingKey?.allowedAccountIds) ? existingKey.allowedAccountIds : null;
  const known = Array.isArray(S.keyAccounts) ? S.keyAccounts : null;
  const locked = known === null;
  const unknownEntries = initialIds ? keyAccessAccounts(initialIds, known || []).filter(item => !item.account) : [];
  const all = el('input', { id: 'key-access-all', type: 'radio', name: 'key-access-mode', value: 'all', checked: initialIds === null });
  const selected = el('input', { id: 'key-access-selected', type: 'radio', name: 'key-access-mode', value: 'selected', checked: initialIds !== null });
  const selectedSet = new Set(initialIds || []);
  const boxes = [];
  const accountRows = [
    ...(known || []).map(a => {
      const box = el('input', { type: 'checkbox', value: a.id, checked: selectedSet.has(a.id), 'data-key-account': a.id });
      boxes.push(box);
      const hint = !accountRoutingEligible(a) ? accountRoutingLabel(a) : '';
      return el('label', { class: 'check-label' }, box, el('span', {}, accountDisplayName(a), ' ', el('span', { class: 'subline mono' }, a.id), hint && [' · ', el('span', { class: 'key-account-hint' }, hint)]));
    }),
    ...unknownEntries.map(({ id, name }) => {
      const box = el('input', { type: 'checkbox', value: id, checked: true, 'data-key-account': id });
      boxes.push(box);
      return el('label', { class: 'check-label' }, box, el('span', { class: 'key-account-hint' }, name));
    }),
  ];
  const warning = notice(L('No accounts selected — this key will be blocked (503) until you allow at least one account.', '未選取任何帳戶——在允許至少一個帳戶之前，此金鑰會被封鎖（503）。', '未选择任何账户——在允许至少一个账户之前，此密钥将被阻止（503）。'), 'amber', { id: 'key-access-empty-warning', hidden: true });
  const list = el('div', { id: 'key-account-list', class: 'key-account-list', hidden: initialIds === null || locked },
    accountRows.length ? accountRows : el('p', { class: 'help' }, L('No accounts connected yet.', '尚未連接任何帳戶。', '尚未连接任何账户。')));
  const syncMode = () => {
    const show = selected.checked && !locked;
    list.hidden = !show;
    warning.hidden = !show || boxes.some(b => b.checked);
  };
  all.addEventListener('change', syncMode);
  selected.addEventListener('change', syncMode);
  for (const box of boxes) box.addEventListener('change', syncMode);
  syncMode();
  const lockedText = existingKey
    ? L('The account list could not be loaded, so only the label can be changed right now.', '無法讀取帳戶清單，目前只能修改標籤。', '无法加载账户列表，目前只能修改标签。')
    : L('The account list could not be loaded, so this key will allow all accounts. Close this and refresh to restrict it.', '無法讀取帳戶清單，此金鑰將允許所有帳戶。請關閉並重新整理以設定限制。', '无法加载账户列表，此密钥将允许所有账户。请关闭并刷新以设置限制。');
  const access = el('fieldset', { id: 'key-access', disabled: locked, 'aria-describedby': locked ? 'key-access-locked' : null },
    el('legend', {}, L('Account access', '帳戶存取', '账户访问')),
    el('div', { class: 'form-stack' },
      el('label', { class: 'check-label' }, all, L('All accounts', '所有帳戶', '所有账户')),
      el('label', { class: 'check-label' }, selected, L('Selected accounts only', '僅限所選帳戶', '仅限所选账户')),
      locked && notice(lockedText, 'amber', { id: 'key-access-locked' }),
      list, warning));
  openDialog(title, description, el('div', { class: 'form-stack' }, el('label', { for: 'dialog-label' }, t('label'), input), access), async () => {
    const label = input.value.trim();
    if (!label) { input.setCustomValidity(L('Enter a label.', '請輸入標籤。')); input.reportValidity(); return false; }
    return action(label, locked ? undefined : selected.checked ? boxes.filter(box => box.checked).map(box => box.value) : null);
  }, submitText);
  input.focus();
}
function editKey(key) {
  keyDialog(L('Edit API key', '編輯 API 金鑰', '编辑 API 密钥'), L('Update the label or restrict which accounts this key may route to.', '更新標籤或限制此金鑰可路由的帳戶。', '更新标签或限制此密钥可路由的账户。'), key, L('Save changes', '儲存變更', '保存更改'), async (label, allowedAccountIds) => {
    const data = allowedAccountIds !== undefined ? { label, allowedAccountIds } : { label };
    await api(`/keys/${encodeURIComponent(key.id)}`, { method: 'PATCH', data });
    await mutationDone(L('API key updated.', '已更新 API 金鑰。', '已更新 API 密钥。'));
  });
}
function revokeKey(key) {
  confirmDialog(L('Revoke this API key?', '撤銷此 API 金鑰？'), L('Clients using this key will lose access. This cannot be undone. Create a replacement first if uninterrupted access is needed.', '使用此金鑰的客戶端將失去存取權，此操作無法還原。如需保持存取，請先建立替代金鑰。'), key.preview ? `${key.label} · ${key.preview}` : key.label, async () => { revealedKeys.delete(key.id); await api(`/keys/${encodeURIComponent(key.id)}`, { method: 'DELETE' }); await mutationDone(L('API key revoked.', '已撤銷 API 金鑰。')); }, L('Revoke key', '撤銷金鑰'), true);
}

hooks.render = render;
hooks.updateContent = updateContent;
hooks.refresh = refresh;
hooks.goto = goto;
hooks.expireSession = expireSession;
hooks.addAccount = addAccount;
hooks.signInControls = signInControls;
hooks.createKey = createKey;
hooks.editKey = editKey;
hooks.revokeKey = revokeKey;
hooks.scheduleRefresh = scheduleRefresh;
hooks.maybeAutoRefresh = maybeAutoRefresh;

async function boot() {
  applyPreferences(); applyRouteFromHash();
  if (DEMO) {
    S.authenticated = true; S.csrf = 'demo-csrf-not-a-real-session';
    if (STATIC_DEMO) S.nextAuto = Date.now() + 300000;
    render(); await refresh(); return;
  }
  render();
  S.authRequired = true;
  try { const session = await api('/session'); if (session.authenticated === true && typeof session.csrf === 'string' && session.csrf) { S.authenticated = true; S.authRequired = session.authRequired !== false; S.csrf = session.csrf; S.loginError = ''; applyRouteFromHash(); render(); await refresh(); } }
  catch (error) { if (error.status !== 401) S.loginError = safeError(error); else S.loginError = ''; }
  finally { S.checkingSession = false; if (!S.authenticated) render(); }
}
boot();
