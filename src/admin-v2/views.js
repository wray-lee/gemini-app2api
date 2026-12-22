'use strict';

import { L, t, reasonLabel } from './i18n.js';
import {
  $,
  DEMO,
  S,
  GITHUB_REPO_URL,
  GEMINI_ACTIVITY_URL,
  updates,
  revealedKeys,
  D,
  editableSettings,
  savePref,
  el,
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
  relativeTime,
  formatBytes,
  readableMilliseconds,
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
  versionTag,
  gatewayBaseUrl,
  gatewayMcpUrl,
  mcpEndpointEnabled,
  toast,
  copy,
  download,
  captureFocus,
  restoreFocus,
  telemetryErrorChips,
  accountName,
  accountRoutingEligible,
  accountStatus,
  accountIdentity,
  KNOWN_REQUEST_PATHS,
  isNormalRequest,
  modelEvidence,
  modelEvidenceLabel,
  localRoutingState,
  safeError,
  api,
  closeDialog,
  openDialog,
  confirmDialog,
  hooks,
} from './state.js';
import {
  quotaView,
  accountAttentionReasons,
  upstreamErrorView,
} from './accounts.js';

function setupJourney() {
  const accounts = S.accounts || S.overview.accounts || [], signedIn = accounts.some(a => a.enabled && (a.authenticationStatus === 'signed_in' || a.status === 'ready'));
  const keyCount = Number.isInteger(S.overview.keyCount) ? S.overview.keyCount : null;
  const success = (S.overview.requests || []).find(r => isNormalRequest(r) && r.status >= 200 && r.status < 300 && !r.errorCode);
  const inspected = Boolean(success && S.lastInspectedRequestId === success.id);
  const steps = [
    [L('Connect an account', '連接帳戶'), signedIn, L('Signed in; model access is verified separately.', '已登入；模型存取會獨立驗證。')],
    [L('Create a client key', '建立客戶端金鑰'), keyCount !== null && keyCount > 0, keyCount === null ? L('Key count not supplied.', '未提供金鑰數量。') : L(`${keyCount} active keys reported.`, `已回報 ${keyCount} 個有效金鑰。`)],
    [L('Copy client configuration', '複製客戶端設定'), S.configCopied, L('Local clipboard action only; not a connection check.', '只記錄本次畫面的複製操作，並非連線檢查。')],
    [L('Observe a normal request', '觀察正常請求'), Boolean(success), L('Based on the current process request sample, not durable history.', '依據目前程序的請求樣本，並非持久歷史紀錄。')],
    [L('Inspect the result', '檢視結果'), inspected, L('Check the recorded outcome and evidence.', '檢查已記錄的結果及證據。')],
  ];
  let title, note, action;
  if (!accounts.length) { title = L('Connect your first account', '連接第一個帳戶'); note = L('Sign in with Google, then create a separate key for your client. No generation starts automatically.', '先使用 Google 登入，再為客戶端建立獨立金鑰。不會自動開始生成。'); action = hooks.signInControls(); }
  else if (!signedIn) { title = L('Review account access', '檢查帳戶存取'); note = L('No enabled, signed-in account is reported. Review the account evidence before connecting a client.', '未回報已啟用並登入的帳戶。請先檢查帳戶證據。'); action = link('accounts', L('Review accounts', '檢查帳戶'), { class: 'button primary' }); }
  else if (keyCount === null || keyCount === 0) { title = L('Create a key for your client', '為客戶端建立金鑰'); note = L('Account sign-in is recorded. A caller key is separate from your admin session and Google credentials.', '已記錄帳戶登入。呼叫端金鑰與管理員登入階段及 Google 憑證分開。'); action = link('keys', L('Create an API key', '建立 API 金鑰'), { class: 'button primary' }); }
  else if (!S.configCopied) { title = L('Connect your client', '設定客戶端連線'); note = L('Copy a supported example with the actual base URL. Supply your key through an environment variable.', '複製包含實際 Base URL 的支援範例，並透過環境變數提供金鑰。'); action = link('models', L('Open client setup', '開啟客戶端設定'), { class: 'button primary', id: 'connect-client' }); }
  else if (!success) { title = L('Make your first normal request', '發出第一個正常請求'); note = L('The example was copied in this view; no successful caller response is observed in this process sample yet. Run it in your client, then refresh here.', '本次畫面已複製範例；目前程序樣本尚未觀察到成功呼叫端回應。請在客戶端執行，再重新整理此頁。'); action = link('models', L('Review client configuration', '檢查客戶端設定'), { class: 'button primary' }); }
  else if (!inspected) { title = L('Inspect the observed result', '檢視已觀察結果'); note = L('A successful normal request is present in the current sample. Review its metadata; this is not a future availability guarantee.', '目前樣本有成功正常請求。請檢視其中繼資料；這不保證之後的可用性。'); action = btn(L('Inspect request', '檢視請求'), () => inspectRequest(requestMetadata(success)), { class: 'primary' }); }
  else { title = L('Your next operation, without the noise', '專注下一項操作'); note = L('Review current routing and failures below. Observations are historical evidence, not a live upstream health probe.', '在下方檢查目前路由及失敗紀錄。觀察屬歷史證據，並非即時上游健康探測。'); action = link('requests', L('Explore requests', '檢視請求紀錄'), { class: 'button primary' }); }
  return el('section', { class: 'panel setup-journey', id: 'setup-journey' }, el('div', { class: 'journey-main' }, el('div', {}, el('p', { class: 'eyebrow' }, L('NEXT SAFE STEP', '下一步')), el('h2', {}, title), el('p', {}, note)), action), fold('setup-progress', L('Connection journey & evidence', '接入流程與證據'), el('ol', { class: 'journey-steps' }, steps.map(([label, done, detail]) => el('li', { 'data-observed': String(done) }, el('span', { class: 'journey-marker', 'aria-hidden': 'true' }, done ? '✓' : '—'), el('div', {}, el('strong', {}, label), el('p', {}, detail)), badge(done ? L('Observed', '已觀察') : L('Not observed here', '本畫面未觀察'), done ? 'teal' : ''))))));
}

function overviewModelTelemetry() {
  const o = S.overview || {};
  const models = o.models || ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto'];
  const byModel = o.modelTelemetry?.byModel || {};
  return panel(
    L('Model Traffic & Reliability', '模型流量與穩定性分佈'),
    L('Metadata only · Zero prompt logging', '僅統計中繼資料 · 零提示詞日誌'),
    body(el('div', { class: 'telemetry-grid' }, models.map(model => {
      const s = byModel[model] || {};
      const reqs = s.requests ?? 0;
      const ok = s.successes ?? 0;
      const fail = s.failures ?? 0;
      const inFlight = s.inFlight ?? 0;
      const tone = fail > 0 && ok === 0 ? 'rose' : reqs > 0 ? 'teal' : '';
      const statusText = reqs > 0 ? L(`${num(ok)}/${num(reqs)} ok`, `${num(ok)}/${num(reqs)} 成功`) : L('Idle', '尚無流量');
      return el('article', { class: 'telemetry-card', 'data-telemetry-model': model },
        el('div', { class: 'telemetry-card-head' },
          el('div', { class: 'telemetry-model-title' },
            mono(model),
            inFlight > 0 && badge(L(`${num(inFlight)} active`, `${num(inFlight)} 執行中`), 'amber')),
          badge(statusText, tone)),
        el('dl', { class: 'telemetry-stats' },
          [[L('Requests', '請求'), num(reqs), 'number'],
            [L('Output bytes', '輸出大小'), formatBytes(s.outputBytes ?? 0), 'number mono'],
            [L('Retries', '重試'), num(s.retries ?? 0), 'number'],
            [L('Soft errors', '軟錯誤'), num(s.softErrors ?? 0), 'number'],
            [L('Quota errors', '配額錯誤'), num(s.quotaErrors ?? 0), 'number'],
            [L('Failures', '失敗'), num(fail), 'number'],
          ].map(([label, value, cls]) => el('div', { class: 'telemetry-stat' }, el('dt', { title: label }, label), el('dd', { class: cls }, value)))),
        telemetryErrorChips(s));
    }))),
    badge(L('Zero prompt logging', '零提示詞日誌'), 'teal'),
    { id: 'overview-model-telemetry' },
  );
}

function overviewPage() {
  const o = S.overview, m = o.metrics, accounts = S.accounts || o.accounts, routing = localRoutingState(), evidence = modelEvidence(accounts);
  const samples = o.requests.some(r => finite(r.durationMs));
  const count = category => accounts.filter(a => accountAttentionReasons(a).some(r => r.category === category)).length;
  const attention = (label, category, tone) => btn([el('span', {}, label), el('strong', { class: 'number' }, num(count(category)))], () => { S.accountCategory = category; S.accountAttention = category === 'action'; S.accountStatus = ''; S.accountQuickFilter = ''; S.accountPlan = ''; hooks.goto('accounts'); }, { class: `attention-tile ${tone}`, 'data-overview-category': category });
  const setupNeeded = !accounts.some(a => a.enabled && (a.authenticationStatus === 'signed_in' || a.status === 'ready')) || !o.keyCount;
  return [
    panel(L('Gateway', '閘道'), null, body(el('div', { class: 'overview-status', id: 'overview-status' }, badge(routing.label, routing.ready ? 'teal' : 'amber'), el('span', {}, L(`${accounts.filter(accountRoutingEligible).length} routable accounts`, `${accounts.filter(accountRoutingEligible).length} 個可路由帳戶`)), el('span', {}, L(`${m.requests} requests · ${m.errors} errors since restart`, `重啟後 ${m.requests} 個請求 · ${m.errors} 個錯誤`))), el('div', { class: 'actions overview-shortcuts' }, link('playground', [icon('playground'), L('Test request', '測試請求')], { id: 'open-test-request', class: 'button primary' }), link('models', L('Client setup', '客戶端設定'), { class: 'button' }))), null, { id: 'overview-quickstart' }),
    overviewModelTelemetry(),
    setupNeeded ? setupJourney() : fold('overview-setup', L('Client connection guide', '客戶端接入指引'), setupJourney(), false, { class: 'panel section-fold' }),
    panel(L('Recent requests', '最近請求'), null, o.requests.length ? requestsTable(o.requests.slice(0, 5)) : empty(L('No requests yet', '尚未有請求'), L('Send a test request to check the gateway.', '發送測試請求以檢查閘道。')), link('requests', L('All requests →', '全部請求 →'), { class: 'button quiet' })),
    fold('overview-accounts', L('Account usage snapshots', '帳戶用量快照'), body(table([t('account'), t('status'), L('Google quota snapshot', 'Google 配額快照')], accounts.slice(0, 5).map(a => [accountIdentity(a), accountStatus(a), quotaView(a)]), L('Account routing snapshots', '帳戶路由快照')), link('accounts', L('Manage accounts →', '管理帳戶 →'), { class: 'button quiet' })), false, { class: 'panel section-fold' }),
    fold('overview-details', L('Status details & monitoring', '狀態詳情與監察'), el('div', { class: 'stack' },
      el('div', { class: 'evidence-grid', id: 'overview-evidence' }, panel(L('Local routing', '本機路由'), null, body(el('p', { class: 'help' }, routing.detail))), panel(L('Observed model evidence', '已觀察模型證據'), L('Historical observations, not a live Google check.', '歷史觀察，並非即時 Google 檢查。'), body(badge(modelEvidenceLabel(evidence), evidence.verified ? 'teal' : evidence.rejected ? 'rose' : ''), el('p', { class: 'help' }, evidence.latestVerifiedAt ? L('Last verified: ', '上次成功驗證：') + date(evidence.latestVerifiedAt) : L('No successful model evidence supplied.', '未提供成功模型證據。'))))),
      el('div', { class: 'attention-grid' }, attention(L('Action needed', '需要行動'), 'action', 'rose'), attention(L('Routing paused', '路由暫停'), 'pause', 'amber'), attention(L('Data freshness', '資料新鮮度'), 'freshness', 'neutral')),
      fold('overview-monitoring', L('Process metrics, latency & audit', '程序數據、延遲與稽核'), el('div', { class: 'stack' }, el('div', { class: 'metrics', id: 'overview-metrics' }, metric(t('requestsCount'), num(m.requests), L('Since process start', '自程序啟動起'), 'requests'), metric(L('Success rate', '成功率'), m.requests > 0 && finite(m.successRate) ? num(m.successRate) : L('No samples', '未有樣本'), L(`${num(m.errors)} recorded errors`, `已記錄 ${num(m.errors)} 個錯誤`), 'check', m.requests > 0 && finite(m.successRate) ? '%' : ''), metric(L('P50 latency', 'P50 延遲'), samples && finite(m.p50Ms) ? num(m.p50Ms) : L('No samples', '未有樣本'), samples ? L(`P95 ${duration(m.p95Ms)}`, `P95 ${duration(m.p95Ms)}`) : L('Measured request durations only', '只使用已量度請求耗時'), 'clock', samples && finite(m.p50Ms) ? 'ms' : ''), metric(L('Active requests', '執行中請求'), num(m.active), L('Reported by this process', '由此程序回報'), 'sessions')), panel(L('Request latency', '請求延遲'), null, latencyChart(o.requests)), panel(L('Audit trail', '稽核紀錄'), null, body((o.audit || []).length ? o.audit.slice(0, 5).map(a => el('div', { class: 'audit-item' }, mono(a.action), el('p', {}, a.target || '—'), el('time', { datetime: a.at }, date(a.at)))) : empty()))), false, { class: 'panel section-fold' })), false, { class: 'panel section-fold' })];
}

function presetSnippetText(preset = S.preset) {
  const base = gatewayBaseUrl();
  if (preset === 'cline') {
    return `// Plan / Daily Flagship: gemini-neon (256k Pro · ~1.6-2x quota; gemini-argon aliases here)\n// Fast / High-Volume:    gemini-helium (256k · ~2x faster)\n// Google AI Pro / Ultra: gemini-carbon\n{\n  "apiProvider": "openai",\n  "openAiBaseUrl": ${JSON.stringify(base)},\n  "openAiModelId": "gemini-neon"\n}`;
  }
  if (preset === 'mcp') {
    const mcpUrl = gatewayMcpUrl();
    return JSON.stringify({
      mcpServers: {
        'gemini-app': {
          type: 'http',
          url: mcpUrl,
          headers: {
            Authorization: 'Bearer ${GEMINI_GATEWAY_KEY}',
          },
        },
      },
    }, null, 2);
  }
  if (preset === 'curl') {
    return `curl ${JSON.stringify(`${base}/chat/completions`)} \\\n  -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"gemini-neon","messages":[{"role":"user","content":"Hi"}]}'`;
  }
  return `model = "gemini-neon" # 256k Pro (~1.6-2x quota vs gemini-helium)\nmodel_provider = "gemini_app2api"\n[model_providers.gemini_app2api]\nbase_url = ${JSON.stringify(base)}\nenv_key = "GEMINI_GATEWAY_KEY"\nwire_api = "responses"`;
}

function bottomDeck() {
  const o = S.overview || {};
  const latestFailover = (o.failovers || [])[0];
  const recent = (o.requests || []).slice(0, 5).map(requestMetadata);
  const keyCount = Number.isInteger(o.keyCount) ? o.keyCount : (S.keys ? S.keys.filter(k => !k.revokedAt).length : 0);
  return el('section', { class: 'bottom-deck', id: 'mission-bottom-deck', 'aria-label': L('Recent traffic and quick connect', '近期流量與快速接入') },
    el('div', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('div', {}, el('h2', {}, L('Recent Traffic & Failovers', '近期流量與故障轉移')), el('p', {}, L('Metadata only · Zero prompt logging', '僅記錄中繼資料 · 零提示詞日誌'))),
        el('div', { class: 'actions' }, btn([icon('download'), L('Export JSON', '匯出 JSON')], () => exportRequests(), { class: 'compact' }), link('requests', L('All requests →', '全部請求 →'), { class: 'button compact quiet' }))),
      latestFailover && el('div', { class: 'failover-banner' },
        el('span', {}, el('strong', {}, L('Auto-failover recorded: ', '已記錄自動故障轉移：')), mono(latestFailover.sessionId), ' ', mono(`${accountName(latestFailover.from)} → ${accountName(latestFailover.to)}`), ` (${reasonLabel(latestFailover.reason)})`),
        mono(relativeTime(latestFailover.at))),
      recent.length ? el('div', { class: 'feed-list' }, recent.map(r => {
        const code = Number(r.status);
        const tone = code >= 200 && code < 300 ? 'ok' : code === 429 ? 'warn' : code >= 400 ? 'err' : '';
        return el('div', { class: 'feed-row' },
          el('div', { class: 'feed-left' },
            el('span', { class: `status-code ${tone}` }, r.status ?? '—'),
            mono(r.model || '—'),
            el('span', { class: 'mono subtle' }, r.errorCode || r.path || '—'),
            badge(accountName(r.accountId))),
          el('div', { class: 'feed-right' },
            el('span', { class: 'mono number muted' }, duration(r.durationMs)),
            el('span', { class: 'subtle', style: 'font-size:11px' }, relativeTime(r.at)),
            btn(L('Inspect', '檢視'), () => inspectRequest(r), { class: 'compact quiet', 'aria-label': `${L('Inspect', '檢視', '查看')} ${r.id || ''}`.trim() })));
      })) : body(empty(L('No requests yet', '尚未有請求'), L('Run a request from your client or Playground to observe gateway traffic.', '從客戶端或測試頁發送請求後，流量中繼資料會顯示於此。')))),
    el('div', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('div', {}, el('h2', {}, L('Quick Connect & Keys', '快速接入與金鑰')), el('p', {}, L('Supply GEMINI_GATEWAY_KEY via environment variable.', '請透過環境變數提供 GEMINI_GATEWAY_KEY。'))),
        el('div', { class: 'actions' }, btn([icon('plus'), L('New key', '建立金鑰')], () => hooks.createKey(), { class: 'compact primary' }), link('keys', L('Keys →', '金鑰 →'), { class: 'button compact quiet' }))),
      el('div', { class: 'connect-body' },
        el('div', { class: 'key-mini-row' },
          el('div', {}, el('strong', {}, L('Client API Keys', '客戶端 API 金鑰')), el('span', { class: 'muted', style: 'margin-left:8px' }, L(`${keyCount} active`, `${keyCount} 個有效`))),
          link('keys', L('Manage / Reveal →', '管理／顯示 →'), { class: 'button compact' })),
        el('div', { class: 'row' },
          el('span', { class: 'muted', style: 'font-size:11.5px;font-weight:560' }, L('Recommended Dual-Model Preset:', '推薦雙模型配置預設：', '推荐双模型配置预设：')),
          el('div', { class: 'preset-tabs', role: 'group', 'aria-label': L('Client preset', '客戶端預設', '客户端预设') },
            [['codex', 'Codex CLI'], ['cline', 'Cline / Roo'], ['mcp', 'MCP'], ['curl', 'cURL']].map(([key, label]) => btn(label, () => { S.preset = key; hooks.updateContent(); }, { class: 'preset-tab', 'data-preset': key, 'aria-pressed': String(S.preset === key) })))),
        S.preset === 'mcp' && !mcpEndpointEnabled() && el('p', { class: 'help' }, badge(L('MCP disabled', 'MCP 已停用'), 'amber'), ' ', L('Enable POST /mcp in ', '請先於設定啟用 POST /mcp：'), link('settings', L('Settings →', '設定 →'))),
        el('pre', { class: 'deck-snippet', tabindex: '0', 'aria-label': L('Quick connect configuration', '快速接入設定') }, presetSnippetText()),
        el('div', { class: 'row' },
          btn([icon('copy'), L('Copy preset', '複製配置')], () => copy(presetSnippetText()), { class: 'compact' }),
          link('models', L('Full client setup →', '完整客戶端設定 →'), { class: 'button compact quiet' })))));
}

function sessionsPage() {
  return [el('div', { class: 'panel' }, el('search', { class: 'filterbar' }, el('label', { for: 'session-search', class: 'search' }, L('Find session, account or reason', '尋找工作階段、帳戶或原因'), el('input', { id: 'session-search', type: 'search', autocorrect: 'off', autocapitalize: 'none', spellcheck: 'false', value: S.sessionQuery, placeholder: L('Filter routing activity…', '篩選路由活動…'), onInput: event => { S.sessionQuery = event.target.value; $('session-results').replaceChildren(sessionResults()); } })))), el('div', { id: 'session-results', class: 'stack', tabindex: '-1' }, sessionResults())];
}
function sessionResults() {
  const query = S.sessionQuery.trim().toLowerCase();
  const clearSearch = () => { S.sessionQuery = ''; const input = $('session-search'); if (input) { input.value = ''; input.focus({ preventScroll: true }); } $('session-results')?.replaceChildren(sessionResults()); };
  const noMatchBlock = desc => el('div', {}, empty(t('noMatch'), desc), btn(L('Clear search', '清除搜尋', '清除搜索'), clearSearch, { class: 'empty-clear', 'data-clear-session-search': '' }));
  const sessions = (S.overview.sessions || []).filter(s => `${s.id} ${s.accountId} ${accountName(s.accountId)}`.toLowerCase().includes(query));
  const failovers = (S.overview.failovers || []).filter(f => `${f.sessionId} ${f.from} ${f.to} ${f.reason} ${reasonLabel(f.reason)} ${accountName(f.from)} ${accountName(f.to)}`.toLowerCase().includes(query));
  const sessionsBody = sessions.length
    ? table([L('Session ID', '工作階段識別碼'), t('account'), L('Turns', '輪數'), L('In flight', '執行中'), L('Last used', '上次使用')], sessions.map(s => [mono(s.id), accountName(s.accountId), mono(num(s.turns)), badge(num(s.inFlightCount ?? Number(s.inFlight)), s.inFlight ? 'violet' : ''), date(s.lastUsedAt)]), t('sessions'))
    : query ? noMatchBlock(L('Clear your search to see all recorded sessions.', '清除搜尋以查看所有工作階段紀錄。', '清除搜索以查看所有会话记录。')) : empty();
  const failoversBody = failovers.length
    ? table([t('time'), L('Session', '工作階段'), L('From → to', '來源 → 目標'), L('Reason', '原因')], failovers.map(f => [date(f.at), mono(f.sessionId), el('span', {}, accountName(f.from), el('span', { class: 'muted' }, ' → '), accountName(f.to)), el('div', {}, reasonLabel(f.reason), f.reason && reasonLabel(f.reason) !== f.reason && el('span', { class: 'subline mono' }, f.reason))]), L('Failover history', '故障轉移紀錄'))
    : query ? noMatchBlock(L('Clear your search to see all recorded failovers.', '清除搜尋以查看所有故障轉移紀錄。', '清除搜索以查看所有故障转移记录。')) : empty();
  return el('div', { class: 'stack' },
    panel(L('Session routing preferences', '工作階段路由偏好'), L('Account preferences and activity, not session admission locks or conversation content.', '帳戶偏好及活動紀錄，並非 session 拒收鎖，亦不包含對話內容。'), sessionsBody, badge(num(sessions.length))),
    panel(L('Failover history', '故障轉移紀錄'), L('Recorded account changes, not a claim that interrupted output was replayed.', '已記錄的帳戶變更，不代表已重播中斷的輸出。'), failoversBody, badge(num(failovers.length), failovers.length ? 'amber' : '')));
}

function requestMetadata(r) {
  const result = {}; // Explicit allowlist: never include messages, URLs, payloads or arbitrary error text.
  for (const key of ['id', 'at', 'path', 'model', 'accountId', 'status', 'durationMs', 'errorCode', 'toolCalls', 'continued', 'prefixCacheStatus', 'prefixCacheBypassReason', 'prefixCacheCommitRejection']) {
    const value = r[key];
    if (['number', 'boolean'].includes(typeof value) || value === null) result[key] = value;
    else if (typeof value === 'string') {
      if (key === 'path') {
        const cleanPath = value.split(/[?#]/, 1)[0];
        result[key] = KNOWN_REQUEST_PATHS.includes(cleanPath) ? cleanPath : '[other endpoint]';
      }
      else if (key === 'errorCode') result[key] = /^[A-Z0-9_]{1,64}$/.test(value) ? value : '[redacted]';
      else if (key === 'prefixCacheStatus') result[key] = ['hit', 'miss', 'seed', 'bypass', 'fallback', 'disabled'].includes(value) ? value : '[redacted]';
      else if (key === 'prefixCacheBypassReason' || key === 'prefixCacheCommitRejection') result[key] = /^[a-z_]{1,40}$/.test(value) && value !== '__proto__' && value !== 'prototype' && value !== 'constructor' ? value : '[redacted]';
      else result[key] = /https?:|@|Bearer\s|sk-|gsk_/i.test(value) ? '[redacted]' : value.slice(0, 160);
    }
  }
  return result;
}
function filteredRequests() {
  const f = S.filters, q = f.query.trim().toLowerCase();
  return (S.overview?.requests || []).map(requestMetadata).filter(r => (!q || `${r.id} ${r.path} ${r.model} ${r.accountId} ${r.errorCode || ''}`.toLowerCase().includes(q)) && (!f.status || (f.status === 'errors' ? Number(r.status) >= 400 : Number(r.status) >= 200 && Number(r.status) < 400)) && (!f.model || r.model === f.model) && (!f.account || r.accountId === f.account));
}
function requestsTable(requests) {
  return table([L('Request / time', '請求／時間'), t('model'), t('account'), t('status'), t('latency'), L('Details', '詳細資料')], requests.map(raw => { const r = requestMetadata(raw); return [el('div', {}, mono(r.id), el('span', { class: 'subline' }, date(r.at, true))), el('div', {}, mono(r.model), el('span', { class: 'subline mono' }, r.path)), accountName(r.accountId), el('div', {}, badge(r.status ?? '—', Number(r.status) >= 400 ? 'rose' : Number(r.status) >= 200 && Number(r.status) < 400 ? 'teal' : ''), r.continued === true && el('span', { class: 'subline' }, badge(L('Prefix hit', '前綴命中', '前缀命中'), 'teal')), r.errorCode && el('span', { class: 'subline mono request-error-code' }, r.errorCode)), mono(duration(r.durationMs)), btn(L('Inspect', '檢視'), () => inspectRequest(r), { class: 'compact quiet', 'data-request-id': r.id, 'aria-label': `${L('Inspect', '檢視', '查看')} ${r.id || ''}`.trim() })]; }), L('Request metadata', '請求中繼資料'));
}
let requestCountTimer = null;
function announceRequestCount(text) {
  clearTimeout(requestCountTimer);
  const live = $('request-count-live');
  if (!live) return;
  requestCountTimer = setTimeout(() => { if ($('request-count-live')) $('request-count-live').textContent = text; }, 250);
}
function requestsPage() {
  const f = S.filters, o = S.overview;
  const changed = (key, value) => { f[key] = value; f.page = 1; $('request-results').replaceChildren(requestResults()); };
  return [panel(L('Request explorer', '請求檢視器'), L('Latest returned sample only. Export includes all matching rows, not just this page.', '只顯示最近回傳的樣本。匯出包含所有符合的紀錄，並非只有此頁。'), [el('search', { class: 'filterbar' },
    el('label', { for: 'request-search', class: 'search' }, L('Search metadata', '搜尋中繼資料'), el('input', { type: 'search', id: 'request-search', autocorrect: 'off', autocapitalize: 'none', spellcheck: 'false', value: f.query, placeholder: L('Request ID, path, error…', '請求識別碼、路徑、錯誤…'), onInput: e => changed('query', e.target.value) })),
    el('label', { for: 'request-status' }, t('status'), select('request-status', [['', L('All outcomes', '所有結果')], ['errors', L('Errors (4xx / 5xx)', '錯誤 (4xx／5xx)')], ['success', L('Success (2xx / 3xx)', '成功 (2xx／3xx)')]], f.status, value => changed('status', value))),
    el('label', { for: 'request-model' }, t('model'), select('request-model', [['', L('All models', '所有模型')], ...[...new Set([...(o.models || []), ...o.requests.map(r => r.model).filter(Boolean)])].map(m => [m, m])], f.model, value => changed('model', value))),
    el('label', { for: 'request-account' }, t('account'), select('request-account', [['', L('All accounts', '所有帳戶')], ...(S.accounts || []).map(a => [a.id, a.label || a.id])], f.account, value => changed('account', value)))),
    el('span', { id: 'request-count-live', class: 'sr-only', role: 'status', 'aria-live': 'polite' }),
    el('div', { id: 'request-results', tabindex: '-1' }, requestResults())]), notice(L('Privacy by design: local admin views and exports contain no prompts, replies, tool arguments, tokens, or OAuth links. However, explicit models (Neon, Carbon, Helium) still save chats in the Google account according to its Gemini History settings (and are auto-deleted when retired if Auto-delete is enabled in Settings).', '私隱優先：本機管理畫面及匯出不包含提示詞、回覆、工具參數、憑證或 OAuth 連結。但明確指定模型（Neon、Carbon、Helium）仍會依該 Google 帳戶的 Gemini 對話記錄設定保存對話（若已在設定啟用自動刪除，會在對話淘汰時自動刪除）。', '隐私优先：本地管理页面及导出不包含提示词、回复、工具参数、凭据或 OAuth 链接。但明确指定模型（Neon、Carbon、Helium）仍会按该 Google 账户的 Gemini 历史记录设置保存对话（若已在设置中启用自动删除，会在对话淘汰时自动删除）。'))];
}
function repaintRequests(focusId) { const saved = captureFocus(); $('request-results')?.replaceChildren(requestResults()); if (focusId) $(focusId)?.focus({ preventScroll: true }); else restoreFocus(saved); }
function clearRequestFilter(key) {
  const ids = { query: 'request-search', status: 'request-status', model: 'request-model', account: 'request-account' };
  for (const name of Object.keys(ids)) if (!key || key === name) { S.filters[name] = ''; if ($(ids[name])) $(ids[name]).value = ''; }
  S.filters.page = 1; repaintRequests(key ? ids[key] : 'request-search');
}
function requestResults() {
  const rows = filteredRequests(), f = S.filters, pages = Math.max(1, Math.ceil(rows.length / f.size)); f.page = Math.min(f.page, pages);
  const active = ['query', 'status', 'model', 'account'].filter(key => Boolean(f[key]));
  const labels = { query: L('Search', '搜尋'), status: t('status'), model: t('model'), account: t('account') };
  const statusLabels = { errors: L('Errors (4xx / 5xx)', '錯誤 (4xx／5xx)', '错误 (4xx / 5xx)'), success: L('Success (2xx / 3xx)', '成功 (2xx／3xx)', '成功 (2xx / 3xx)') };
  const chipValue = key => key === 'account' ? accountName(f.account) : key === 'status' ? (statusLabels[f.status] || f.status) : f[key];
  const countText = L(`${rows.length} matching / ${S.overview.requests.length} returned · page ${f.page} of ${pages}`, `符合 ${rows.length} 筆／已回傳 ${S.overview.requests.length} 筆 · 第 ${f.page}／${pages} 頁`);
  announceRequestCount(countText);
  const chips = active.length > 0 && el('div', { class: 'filter-chips', 'aria-label': L('Active filters', '生效篩選') }, active.map(key => btn(`${labels[key]}: ${chipValue(key)} ×`, () => clearRequestFilter(key), { id: `clear-request-${key}`, 'aria-label': L('Clear ', '清除') + labels[key] })), btn(L('Clear all filters', '清除全部篩選'), () => clearRequestFilter(), { id: 'clear-request-filters' }));
  return el('div', {}, chips, rows.length ? requestsTable(rows.slice((f.page - 1) * f.size, f.page * f.size)) : el('div', {}, empty(S.overview.requests.length ? t('noMatch') : L('No requests observed yet', '尚未觀察到請求'), S.overview.requests.length ? L('Clear a filter to see the returned sample.', '清除篩選以查看已回傳樣本。') : L('Run a normal request from your configured client, then refresh. This page does not generate requests.', '請在已設定的客戶端發出正常請求，再重新整理。此頁不會生成請求。')), active.length > 0 && btn(L('Clear filters', '清除篩選'), () => clearRequestFilter(), { class: 'empty-clear' })),
    el('div', { class: 'table-foot' }, el('span', { id: 'request-count', tabindex: '-1' }, countText), el('div', { class: 'actions' }, el('label', { for: 'request-page-size', class: 'row' }, L('Rows', '每頁筆數'), select('request-page-size', [10, 25, 50].map(n => [n, n]), f.size, value => { f.size = Number(value); f.page = 1; repaintRequests('request-page-size'); })), btn(t('previous'), () => { f.page--; repaintRequests(f.page <= 1 ? (pages > 1 ? 'request-next' : 'request-count') : 'request-prev'); }, { id: 'request-prev', disabled: f.page <= 1 }), btn(t('next'), () => { f.page++; repaintRequests(f.page >= pages ? (pages > 1 ? 'request-prev' : 'request-count') : 'request-next'); }, { id: 'request-next', disabled: f.page >= pages }))));
}
function exportRequests() { download('requests', { schema: 'admin-request-metadata-v1', demo: DEMO, exportedAt: new Date().toISOString(), snapshotAt: S.lastLoaded, sampleCount: S.overview.requests.length, requests: filteredRequests() }); }
function requestRecovery(r) {
  const account = (S.accounts || []).find(a => a.id === r.accountId);
  let message = L('No verified recovery guidance for this code. Inspect the sanitized diagnostics without assuming a provider cause.', '此錯誤碼未有已驗證的恢復指引。請檢查已清理診斷，不應推斷供應商原因。');
  let label = L('Open diagnostics', '開啟診斷'), route = 'settings', params = { diagnostics: '1' };
  if (r.errorCode === 'NATIVE_PRECONDITION_REQUIRED') { message = L('The upstream rejected this request. This observation does not block later requests locally; no retry allowance is required. Only a later complete validated response verifies access.', '上游拒絕了此請求。此紀錄不會在本機封鎖後續請求，亦不需要重試名額；僅後續完整驗證的回應才能驗證存取。'); if (account) { route = 'accounts'; params = { account: account.id, model: r.model }; label = L('Review affected account / model', '檢視受影響帳戶／模型'); } }
  else if (['ACCOUNT_LOGIN_REQUIRED', 'NATIVE_PERMISSION_OR_AUTH', 'OAUTH_REFRESH_FAILED', 'NATIVE_AUTH_REJECTED'].includes(r.errorCode) && account) { route = 'accounts'; params = { account: account.id }; label = L('Review account evidence', '檢視帳戶證據'); message = L('Review the reported authentication state and original evidence. No sign-in or retry will be started automatically.', '請檢查已回報驗證狀態及原始證據，不會自動登入或重試。'); }
  else if (r.errorCode === 'INVALID_API_KEY') { route = 'keys'; params = {}; label = L('Manage API keys', '管理 API 金鑰'); message = L('The caller key was rejected. Copy an active key or create a new one in API keys.', '呼叫端金鑰被拒絕。請在「API 金鑰」頁複製有效金鑰或建立新金鑰。'); }
  else if (['SESSION_BUSY', 'SESSION_CAPACITY', 'INVALID_SESSION_ID'].includes(r.errorCode)) { route = 'sessions'; params = {}; label = L('Review routing sessions', '檢視路由工作階段'); message = L('Review the reported routing sessions and caller session usage. This action only navigates; it does not retry the request.', '請檢查已回報路由工作階段及客戶端的 session 使用方式。此操作只會切換頁面，不會重試請求。'); }
  return el('section', { class: 'recovery-guide', 'data-request-recovery': '' }, el('h3', {}, L('Safe next step', '安全下一步')), el('p', {}, message), btn(label, () => { closeDialog(); hooks.goto(route, params); }, { id: 'request-recovery-link' }));
}
function inspectRequest(raw) {
  const r = requestMetadata(raw), original = S.overview?.requests?.find(item => item.id === r.id) || r;
  S.lastInspectedRequestId = r.id;
  const failed = Number(r.status) >= 400, succeeded = Number(r.status) >= 200 && Number(r.status) < 300;
  openDialog(L('Request details', '請求詳細資料'), L('Recorded outcome first. Original evidence and safe metadata are available below; unknown causes are not inferred.', '先顯示已記錄結果，下方提供原始證據及安全中繼資料；不會推斷未知原因。'), el('div', { class: 'form-stack' },
    el('div', { class: 'request-outcome' }, badge(r.status ?? t('unknown'), failed ? 'rose' : succeeded ? 'teal' : ''), mono(r.errorCode || (succeeded ? L('Recorded success', '已記錄成功') : L('No error code supplied', '未提供錯誤碼')))),
    definition([[L('Endpoint', '端點'), mono(r.path)], [t('model'), mono(r.model)], [t('account'), accountName(r.accountId)], [t('time'), date(r.at)], [t('latency'), duration(r.durationMs)]]),
    failed && requestRecovery(r),
    fold('request-metadata-details', L('Safe request metadata', '安全請求中繼資料'), el('pre', { tabindex: '0' }, JSON.stringify(r, null, 2))),
    original.nativeEvidence && fold('request-provider-details', L('Native verification & output diagnostics', '原生驗證與輸出診斷'), upstreamErrorView(original.nativeEvidence, r.status)),
    btn([icon('download'), L('Export this request', '匯出此請求')], () => download('request', { schema: 'admin-request-metadata-v1', request: r }), { id: 'export-one-request' })), null);
}

function modelOptions() { return (S.overview.models || []).map(model => [model, model]); }
// gemini-auto lets upstream Auto decide thinking (caller hints are omitted).
function playgroundThinkingLevel(model) { return model === 'gemini-auto' ? null : 2; }
function snippet() {
  const base = location.protocol === 'file:' ? '<GATEWAY_ORIGIN>/v1' : `${location.origin}/v1`;
  const origin = location.protocol === 'file:' ? '<GATEWAY_ORIGIN>' : location.origin;
  const mcpUrl = `${origin}/mcp`;
  const model = S.clientModel || '<MODEL_ID>';
  const thinkingLevel = playgroundThinkingLevel(model);
  if (S.snippet === 'python') return `import os\nfrom openai import OpenAI\n\nclient = OpenAI(\n    base_url=${JSON.stringify(base)},\n    api_key=os.environ["GEMINI_GATEWAY_KEY"],\n)\nresponse = client.chat.completions.create(\n    model=${JSON.stringify(model)},\n    messages=[{"role": "user", "content": "Hello"}],${thinkingLevel !== null ? `\n    extra_body={"thinking_level": ${thinkingLevel}},` : ''}\n)\nprint(response.choices[0].message.content)`;
  if (S.snippet === 'javascript') return `import OpenAI from "openai";\n\nconst client = new OpenAI({\n  baseURL: ${JSON.stringify(base)},\n  apiKey: process.env.GEMINI_GATEWAY_KEY,\n});\nconst response = await client.chat.completions.create({\n  model: ${JSON.stringify(model)},\n  messages: [{ role: "user", content: "Hello" }],${thinkingLevel !== null ? `\n  thinking_level: ${thinkingLevel},` : ''}\n});\nconsole.log(response.choices[0].message.content);`;
  if (S.snippet === 'mcp-http') return JSON.stringify({
    mcpServers: {
      'gemini-app': {
        type: 'http',
        url: mcpUrl,
        headers: {
          Authorization: 'Bearer ${GEMINI_GATEWAY_KEY}',
        },
      },
    },
  }, null, 2);
  if (S.snippet === 'mcp-stdio') return JSON.stringify({
    mcpServers: {
      'gemini-app': {
        command: 'node',
        args: ['/absolute/path/to/gemini-app2api/bin/gemini-gateway', 'mcp'],
        env: {
          GEMINI_GATEWAY_URL: origin,
          GEMINI_GATEWAY_API_KEY: '${GEMINI_GATEWAY_KEY}',
        },
      },
    },
  }, null, 2);
  return `curl ${JSON.stringify(`${base}/chat/completions`)} \\\n  -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify({ model, messages: [{ role: 'user', content: 'Hello' }], ...(thinkingLevel !== null ? { thinking_level: thinkingLevel } : {}) }, null, 2).replace(/'/g, "'\\''")}'`;
}
async function copyClientExample() {
  if (await copy(snippet(), L('Example copied. Run it in your client; no connection was tested.', '已複製範例。請在客戶端執行；尚未進行連線測試。'))) { S.configCopied = true; hooks.updateContent(); }
}
function clientSnippetHelp(snippetType = S.snippet, model = S.clientModel) {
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
function modelsPage() {
  const options = modelOptions(); if (!options.some(([m]) => m === S.clientModel)) S.clientModel = options[0]?.[0] || '';
  const base = location.protocol === 'file:' ? '<GATEWAY_ORIGIN>/v1' : `${location.origin}/v1`;
  const mcpUrl = location.protocol === 'file:' ? '<GATEWAY_ORIGIN>/mcp' : `${location.origin}/mcp`;
  const mcpOn = mcpEndpointEnabled();
  const isMcpSnippet = S.snippet === 'mcp-http' || S.snippet === 'mcp-stdio';
  const modelSelect = select('client-model', options.length ? options : [['', L('No models reported', '未有回報模型')]], S.clientModel, value => {
    S.clientModel = value;
    if ($('client-snippet')) $('client-snippet').textContent = snippet();
    if ($('client-snippet-help')) $('client-snippet-help').textContent = clientSnippetHelp();
  });
  modelSelect.disabled = !options.length;
  const snippetHelp = clientSnippetHelp();
  const clients = panel(L('Client setup', '客戶端設定'), L('Use a caller API key, never your admin password or Google credentials.', '請使用呼叫端 API 金鑰，切勿使用管理員密碼或 Google 憑證。'), body(el('div', { class: 'form-stack' },
    el('div', { class: 'connection-facts' }, el('label', { for: 'client-base' }, 'Base URL', el('input', { id: 'client-base', value: base, readonly: true })), btn([icon('copy'), L('Copy URL', '複製網址')], () => copy(base), { id: 'copy-client-base' }), el('label', { for: 'client-model' }, L('Model', '模型'), modelSelect)),
    el('div', { class: 'connection-mcp-row' },
      el('label', { for: 'client-mcp-url' }, L('MCP Endpoint (Streamable HTTP)', 'MCP 端點（Streamable HTTP）'), el('input', { id: 'client-mcp-url', value: mcpUrl, readonly: true })),
      btn([icon('copy'), L('Copy MCP URL', '複製 MCP 網址')], () => copy(mcpUrl), { id: 'copy-client-mcp' }),
      el('div', { class: 'mcp-status-cell' },
        badge(mcpOn ? L('MCP enabled', 'MCP 已啟用') : L('MCP disabled', 'MCP 已停用'), mcpOn ? 'teal' : 'amber', false, { id: 'client-mcp-status' }),
        link('settings', mcpOn ? L('Settings →', '設定 →') : L('Enable in Settings →', '到設定啟用 →'), { class: 'button compact quiet' }))),
    el('p', { class: 'help' }, L('Key environment variable: ', '金鑰環境變數：'), mono('GEMINI_GATEWAY_KEY'), L(' · Supply it privately in your client environment. This console never inserts a key into examples.', ' · 請在客戶端環境私下設定。管理台不會將金鑰加入範例。')),
    el('div', { class: 'segmented', role: 'group', 'aria-label': L('Example language', '範例語言') }, [['curl', 'cURL'], ['python', 'Python'], ['javascript', 'JavaScript'], ['mcp-http', 'MCP (HTTP)'], ['mcp-stdio', 'MCP (stdio)']].map(([key, name]) => btn(name, () => { S.snippet = key; hooks.updateContent(); }, { id: `snippet-${key}`, 'aria-pressed': String(S.snippet === key), 'data-snippet': key }))),
    el('p', { class: 'help', id: 'client-snippet-help' }, snippetHelp),
    isMcpSnippet && !mcpOn && notice(L('POST /mcp is currently disabled in Settings. Enable it before connecting an MCP client.', 'POST /mcp 目前已在設定中停用，請先啟用再連接 MCP 客戶端。'), 'amber', { id: 'client-mcp-disabled-notice' }),
    el('pre', { id: 'client-snippet', tabindex: '0', 'aria-label': L('Client connection example', '客戶端連線範例') }, snippet()), el('div', { class: 'row' }, btn([icon('copy'), L('Copy example', '複製範例')], copyClientExample, { id: 'copy-snippet', disabled: !isMcpSnippet && !options.length }), link('keys', L('Manage API keys →', '管理 API 金鑰 →'))),
    el('p', { class: 'help', id: 'client-copy-state', role: 'status' }, S.configCopied ? L('Copied in this view, not verified as connected. Run a normal request, then inspect Requests.', '本次畫面已複製，但未驗證連線。請發出正常請求，再到請求頁檢視。') : L('Examples are not executed here. No model request is sent automatically.', '範例不會在此執行，亦不會自動發送模型請求。')))));
  const catalogue = panel(L('Advertised models', '已提供的模型'), L('Reported IDs, not a live access or quota check.', '已回報識別碼，並非即時存取或配額檢查。'), options.length ? options.map(([m]) => el('div', { class: 'model-row' }, el('h3', {}, m), btn([icon('copy'), L('Copy ID', '複製識別碼')], () => copy(m), { id: `copy-model-${m}`, class: 'quiet', 'aria-label': `${L('Copy ID', '複製識別碼', '复制标识')} ${m}` }))) : empty());
  const capabilities = fold('capabilities-details', L('Supported API, prompt tools & limits', '支援 API、提示詞工具與限制'), body(el('div', { class: 'form-stack' }, notice(L('Tool calling uses the disclosed prompt protocol, not native structured function calling. The caller executes tools; this console does not.', '工具呼叫採用已披露的提示詞協議，並非原生結構化函數呼叫。工具由呼叫端執行，本管理台不會執行。')), el('p', {}, L('Chat Completions and Responses support an explicit text, structured-output, and function subset. Ordinary SSE streams incrementally after a 2,048-byte prefix hold, while structured-output and native_search turns buffer until terminal validation. Replay the complete linked history; opaque continuation is unsupported.', 'Chat Completions 及 Responses 支援明確的文字、結構化輸出與函數子集。一般 SSE 會在保留首 2,048 位元組前綴後增量串流；結構化輸出及 native_search 請求則會緩衝至完成終端驗證。每輪須重播完整關聯歷史；不支援不透明續接。')), el('p', {}, L('Token usage reports gateway heuristic estimates (estimated: true), never official Google billing counters. Native search (native_search: true) is a separate explicit opt-in, not OpenAI web_search. Unsupported options fail explicitly.', 'Token 用量回報閘道估算值（estimated: true），並非官方 Google 計費或精確統計。原生搜尋（native_search: true）須獨立明確啟用，並非 OpenAI 內建 web_search 工具。不支援選項會明確報錯。')))), S.capabilitiesOpen, { class: 'panel section-fold' });
  return [clients, fold('model-catalogue', L('Model IDs', '模型識別碼'), catalogue, false, { class: 'panel section-fold' }), capabilities];
}

function playgroundPage() {
  const options = modelOptions();
  if (!options.some(([m]) => m === S.testModel)) S.testModel = options[0]?.[0] || '';
  const reqDetailsText = model => L(`Admin-session request · thinking_level: ${playgroundThinkingLevel(model) ?? 'default'} · non-streaming · no tools. Tests the gateway, not an external client API key. Content stays in this page memory, not exports or browser storage.`, `管理員登入階段請求 · thinking_level: ${playgroundThinkingLevel(model) ?? '預設'} · 非串流 · 不含工具。測試閘道，並非外部客戶端 API 金鑰。內容只留在頁面記憶體，不會加入匯出或瀏覽器儲存。`);
  const modelSelect = select('playground-model', options.length ? options : [['', L('No models reported', '未有回報模型')]], S.testModel, value => { S.testModel = value; const note = $('test-request-details-text'); if (note) note.textContent = reqDetailsText(value); });
  modelSelect.disabled = !options.length || S.testBusy;
  const result = S.testResult;
  const reqThinking = result ? (Object.hasOwn(result, 'requestedThinkingLevel') ? result.requestedThinkingLevel : playgroundThinkingLevel(result.model)) : null;
  return [el('div', { class: 'test-layout' },
    panel(L('Request', '請求'), null, body(el('form', { class: 'form-stack', id: 'playground-form', onSubmit: event => { event.preventDefault(); reviewPlayground(); } },
      el('label', { for: 'playground-model' }, t('model'), modelSelect),
      el('label', { for: 'playground-prompt' }, L('Message', '訊息'), el('textarea', { id: 'playground-prompt', rows: '7', value: S.prompt, disabled: S.testBusy, maxlength: '32000', placeholder: L('e.g. Reply with OK', '例如：請回覆 OK'), onInput: event => { S.prompt = event.target.value; const b = $('playground-review'); if (b) b.disabled = S.testBusy || !S.prompt.trim() || !S.testModel; } })),
      el('p', { class: 'help' }, DEMO ? L('Synthetic demo only; no provider request.', '只限合成示範，不會連接供應商。') : L('Uses the current routing policy and provider quota. Nothing is sent until you confirm.', '使用目前路由政策及供應商配額，確認前不會發送。')),
      el('div', { class: 'actions' }, el('button', { type: 'submit', id: 'playground-review', class: 'primary', disabled: S.testBusy || !S.prompt.trim() || !S.testModel }, icon('playground'), S.testBusy ? L('Sending…', '發送中…') : L('Send request', '發送請求')), S.testBusy && btn(L('Cancel', '取消'), () => S.testController?.abort(), { id: 'playground-cancel' })),
      fold('test-request-details', L('Request details', '請求詳情'), el('p', { class: 'help', id: 'test-request-details-text' }, reqDetailsText(S.testModel)))))),
    panel(L('Response', '回應'), null, body(el('div', { class: 'form-stack', 'aria-busy': String(S.testBusy) },
      el('p', { id: 'playground-state', role: 'status', class: 'help' }, S.testBusy ? L('Waiting for a response…', '正在等候回應…') : S.testError ? L('Request did not complete successfully.', '請求未成功完成。') : S.output ? L('Response received.', '已收到回應。') : L('No request sent yet.', '尚未發送請求。')),
      result && el('div', { id: 'playground-result', class: 'test-result' }, badge(S.testError ? L('Failed / canceled', '失敗／已取消') : S.output ? L('Completed', '已完成') : L('Pending', '處理中'), S.testError ? 'rose' : S.output ? 'teal' : ''), mono(result.model), finite(result.status) && mono(`HTTP ${result.status}`), finite(result.durationMs) && mono(duration(result.durationMs)), fold('test-response-details', L('Response details', '回應詳情'), definition([[L('Requested thinking level', '請求 Thinking level'), reqThinking !== null ? String(reqThinking) : L('Default (auto)', '預設（auto）')], [L('Resolved thinking level', '實際 Thinking level'), result.thinking ?? L('Not supplied', '未提供')], [L('Resolved native mode', '實際原生模式'), result.mode ?? L('Not supplied', '未提供')], [t('time'), date(result.at)]]))),
      S.testError && notice(S.testError, 'rose', { id: 'playground-error', role: 'alert' }),
      S.output && el('pre', { id: 'playground-output', tabindex: '0', 'aria-label': L('Test response', '測試回應') }, S.output),
      !S.testBusy && (S.output || S.testError) && el('div', { class: 'actions' }, S.output && btn([icon('copy'), L('Copy response', '複製回應')], () => copy(S.output), { id: 'copy-test-response' }), btn(L('Clear result', '清除結果'), () => { S.output = ''; S.testError = ''; S.testResult = null; hooks.updateContent(); $('playground-prompt')?.focus({ preventScroll: true }); }, { id: 'clear-test-result' }), link('requests', L('Request history →', '請求紀錄 →')))))))];
}
function reviewPlayground() {
  if (S.testBusy || !S.prompt.trim() || !S.testModel || !modelOptions().some(([m]) => m === S.testModel)) return;
  const model = S.testModel, prompt = S.prompt, thinkingLevel = playgroundThinkingLevel(model);
  confirmDialog(L('Send a model request?', '發送模型請求？'), DEMO ? L('This demo returns a clearly labelled synthetic response. No network or provider request will occur.', '此示範會回傳有明確標示的合成回應，不會發送網絡或供應商請求。') : L('Your message will be sent to the selected model and may consume provider quota. This is a real non-streaming request. Canceling locally does not guarantee that usage is avoided.', '訊息將發送至所選模型，可能消耗供應商配額。這是真實非串流請求，在本地取消並不保證不會產生用量。'), el('div', {}, mono(model), el('p', { class: 'help' }, L(`${prompt.length} characters · thinking_level: ${thinkingLevel ?? 'default'} · no tools`, `${prompt.length} 個字元 · thinking_level: ${thinkingLevel ?? '預設'} · 不含工具`))), () => { closeDialog(); runPlayground(model, prompt); }, DEMO ? L('Run synthetic demo', '執行合成示範') : L('Confirm & send request', '確認並發送請求'));
}
async function runPlayground(model, prompt) {
  if (S.testBusy) return; S.testBusy = true; S.output = ''; S.testError = ''; S.testResult = null; const epoch = S.epoch, started = Date.now();
  const thinkingLevel = playgroundThinkingLevel(model);
  const metadata = { model, requestedThinkingLevel: thinkingLevel, at: new Date().toISOString(), status: null, mode: null, thinking: null, durationMs: null };
  const controller = new AbortController(); S.testController = controller; hooks.updateContent();
  try {
    const result = await api('/playground', { method: 'POST', data: { model, messages: [{ role: 'user', content: prompt }], ...(thinkingLevel !== null ? { thinking_level: thinkingLevel } : {}) }, signal: controller.signal, onResponse: response => {
      metadata.status = response.status;
      const integerHeader = (name, max) => { const value = response.headers.get(name); return /^(?:0|[1-9][0-9]?)$/.test(value || '') && Number(value) <= max ? Number(value) : null; };
      metadata.mode = integerHeader('X-Native-Mode', 32); metadata.thinking = integerHeader('X-Thinking-Level', 4);
    } });
    if (epoch !== S.epoch) return;
    if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const message = result.choices?.[0]?.message;
    if (typeof message?.content !== 'string' || !message.content.trim()) throw { code: 'INVALID_RESPONSE' };
    S.output = `${DEMO ? L('[Synthetic demo response — no provider contacted]\n\n', '[合成示範回應 — 沒有連接供應商]\n\n') : ''}${message.content}`;
    if (result.model && result.model !== model) S.testError = L(`Model mismatch: requested ${model}; response reports ${result.model}. Do not treat this as verification of the requested model.`, `模型不一致：請求 ${model}，回應回報 ${result.model}。請勿將此視為已驗證所請求的模型。`);
  } catch (error) { if (epoch === S.epoch) S.testError = error.name === 'AbortError' ? L('Canceled locally. Provider usage may already have occurred.', '已在本地取消，供應商可能已產生用量。') : safeError(error); }
  finally { S.testBusy = false; S.testController = null; if (epoch === S.epoch && S.authenticated) { metadata.durationMs = Date.now() - started; S.testResult = metadata; hooks.updateContent(); } }
}

async function fetchKeySecret(k) {
  if (revealedKeys.has(k.id)) return revealedKeys.get(k.id);
  const result = await api(`/keys/${encodeURIComponent(k.id)}/reveal`, { method: 'POST', data: {} });
  if (typeof result.key !== 'string' || !result.key) throw { code: 'INVALID_RESPONSE' };
  return result.key;
}
async function copyApiKey(k) {
  if (!S.authenticated) return;
  const epoch = S.epoch, routeEpoch = S.routeEpoch, startRoute = S.route;
  const stale = () => epoch !== S.epoch || routeEpoch !== S.routeEpoch || !S.authenticated || S.route !== startRoute || (Array.isArray(S.keys) && !S.keys.some(item => item.id === k.id && !item.revokedAt));
  try {
    if (!revealedKeys.has(k.id) && typeof ClipboardItem === 'function' && navigator.clipboard?.write) {
      let fetched = '';
      try {
        const itemPromise = fetchKeySecret(k).then(v => {
          if (stale()) throw { code: 'UNAUTHORIZED' };
          fetched = v;
          return new Blob([v], { type: 'text/plain' });
        });
        itemPromise.catch(() => {});
        await navigator.clipboard.write([new ClipboardItem({
          'text/plain': itemPromise,
        })]);
        if (!stale()) toast(L('API key copied to clipboard.', '已複製 API 金鑰到剪貼簿。'));
        return;
      } catch (err) {
        if (stale()) return;
        if (err && typeof err.code === 'string' && !fetched) { toast(safeError(err)); return; }
      }
    }
    if (stale()) return;
    const secret = await fetchKeySecret(k);
    if (stale()) return;
    let copied = false;
    try { await navigator.clipboard.writeText(secret); copied = true; } catch { copied = false; }
    if (stale()) return;
    if (copied) { toast(L('API key copied to clipboard.', '已複製 API 金鑰到剪貼簿。')); return; }
    toast(t('copyFailed'));
    const node = el('pre', { tabindex: '0', class: 'key-fallback-secret' }, secret);
    openDialog(L('Copy API key', '複製 API 金鑰'), t('copyFailed'), el('div', { class: 'form-stack' }, el('strong', {}, k.label || '—'), node), null);
    D.cleanup = () => { node.textContent = ''; };
  } catch (error) { if (!stale()) toast(safeError(error)); }
}
async function toggleRevealKey(k) {
  if (revealedKeys.has(k.id)) { revealedKeys.delete(k.id); hooks.updateContent(); return; }
  if (!S.authenticated) return;
  const epoch = S.epoch, routeEpoch = S.routeEpoch, startRoute = S.route;
  const stale = () => epoch !== S.epoch || routeEpoch !== S.routeEpoch || !S.authenticated || S.route !== startRoute || startRoute !== 'keys' || (Array.isArray(S.keys) && !S.keys.some(item => item.id === k.id && !item.revokedAt));
  try {
    const secret = await fetchKeySecret(k);
    if (stale()) return;
    revealedKeys.set(k.id, secret); hooks.updateContent();
  } catch (error) { if (!stale()) toast(safeError(error)); }
}
function keysPage() {
  const keys = S.keys === null ? null : S.keys.filter(k => !k.revokedAt);
  const base = location.protocol === 'file:' ? '<GATEWAY_ORIGIN>/v1' : `${location.origin}/v1`;
  const mcpUrl = location.protocol === 'file:' ? '<GATEWAY_ORIGIN>/mcp' : `${location.origin}/mcp`;
  const mcpOn = mcpEndpointEnabled();
  const endpointStrip = el('section', { class: 'panel endpoint-strip' }, el('div', { class: 'endpoint-strip-main' },
    el('div', { class: 'endpoint-strip-group' },
      el('div', { class: 'endpoint-strip-copy' }, el('span', { class: 'eyebrow' }, L('OPENAI-COMPATIBLE ENDPOINT', 'OPENAI 相容端點')), el('div', { class: 'endpoint-url-row' }, mono(base), btn([icon('copy'), L('Copy Base URL', '複製 Base URL')], () => copy(base), { id: 'copy-keys-base', class: 'compact' }))),
      el('div', { class: 'endpoint-strip-copy' }, el('span', { class: 'eyebrow' }, L('MCP STREAMABLE HTTP ENDPOINT', 'MCP STREAMABLE HTTP 端點')), el('div', { class: 'endpoint-url-row' }, mono(mcpUrl), btn([icon('copy'), L('Copy MCP URL', '複製 MCP 網址')], () => copy(mcpUrl), { id: 'copy-keys-mcp', class: 'compact' }), badge(mcpOn ? L('Enabled', '已啟用') : L('Disabled', '已停用'), mcpOn ? 'teal' : 'amber', false, { id: 'keys-mcp-status' })))),
    el('div', { class: 'endpoint-strip-aside' }, el('span', { class: 'help' }, L('Bearer keys authenticate both /v1/* and /mcp client requests and can be copied or revoked here anytime.', 'Bearer 金鑰同時驗證 /v1/* 與 /mcp 客戶端請求，可隨時在此複製或撤銷。')), link('models', L('Client setup →', '客戶端設定 →'), { class: 'button compact quiet' }))));
  return [endpointStrip,
    panel(L('Gateway API keys', '閘道 API 金鑰'), L('Only active keys are listed. Revoked keys stop working immediately and are removed from this list.', '只列出有效金鑰。撤銷後會即時失效並從清單移除。'), keys === null ? (S.loading ? el('div', { class: 'loading' }, t('loading')) : empty(L('Keys not loaded', '尚未讀取金鑰'), L('Refresh to retry. No credentials are assumed.', '請重新整理以重試，不會假定任何憑證。'))) : keys.length ? table([t('label'), L('API key', 'API 金鑰'), L('Created', '建立時間'), L('Last used', '上次使用'), L('Actions', '操作')], keys.map(k => {
      const shown = revealedKeys.get(k.id);
      const secretCell = k.copyable === false
        ? el('div', { class: 'key-secret-cell' }, badge(L('Legacy hashed key', '舊版雜湊金鑰')), el('span', { class: 'subline' }, L('Create a new key to enable copying', '建立新金鑰即可隨時複製')))
        : el('div', { class: 'key-secret-cell' }, el('code', { class: `mono key-preview${shown ? ' is-revealed' : ''}`, 'data-key-preview': k.id }, shown || k.preview || 'gsk_••••••••••••'), btn([icon(shown ? 'eyeOff' : 'eye'), shown ? L('Hide', '隱藏') : L('Show', '顯示')], () => toggleRevealKey(k), { class: 'compact quiet', 'data-action': 'reveal-key', 'data-id': k.id, 'aria-pressed': String(Boolean(shown)), 'aria-label': `${shown ? L('Hide', '隱藏') : L('Show', '顯示')} ${k.label || ''}`.trim() }));
      const actionCell = el('div', { class: 'row key-actions' },
        btn([icon('copy'), L('Copy key', '複製金鑰')], () => copyApiKey(k), { class: 'compact', 'data-action': 'copy-key', 'data-id': k.id, disabled: k.copyable === false, 'aria-label': `${L('Copy key', '複製金鑰', '复制密钥')} ${k.label || ''}`.trim(), title: k.copyable === false ? L('Legacy key stored as hash only; create a new key to copy.', '舊版金鑰僅儲存雜湊值；請建立新金鑰以支援複製。') : L('Copy full API key to clipboard', '複製完整 API 金鑰到剪貼簿') }),
        btn(L('Revoke', '撤銷'), () => hooks.revokeKey(k), { class: 'compact danger', 'data-action': 'revoke-key', 'data-id': k.id, 'aria-label': `${L('Revoke', '撤銷', '撤销')} ${k.label || ''}`.trim() }));
      return [k.label || '—', secretCell, date(k.createdAt), date(k.lastUsedAt), actionCell];
    }), t('keys')) : empty(L('No active API keys', '沒有有效 API 金鑰'), L('Create a separate key for each client so you can copy or revoke it independently.', '為每個客戶端建立獨立金鑰，方便隨時複製或撤銷。')))];
}

function isSafeCommitRejectionEntry([reason, count]) {
  return (
    /^[a-z_]{1,40}$/.test(reason) &&
    reason !== '__proto__' && reason !== 'prototype' && reason !== 'constructor' &&
    typeof count === 'number' && Number.isSafeInteger(count) && count > 0
  );
}
function prefixCacheStatsText(pc) {
  if (!pc || typeof pc !== 'object') return '';
  const kb = (Number(pc.savedWireBytes || 0) / 1024).toFixed(1);
  const maxEntries = pc.maxEntries ?? 128;
  const maxPerOwner = pc.maxEntriesPerOwner ?? Math.min(8, maxEntries);
  const rejected = pc.commitRejections && typeof pc.commitRejections === 'object' && !Array.isArray(pc.commitRejections)
    ? Object.entries(pc.commitRejections).filter(isSafeCommitRejectionEntry).slice(0, 32).map(([reason, count]) => `${reason} × ${count}`).join(', ')
    : '';
  const rejectedText = rejected ? L(` · commit rejected: ${rejected}`, ` · 寫入被拒：${rejected}`, ` · 写入被拒：${rejected}`) : '';
  return L(
    `Live stats: ${pc.hits ?? 0} hits · ${pc.misses ?? 0} misses · ${pc.seeds ?? 0} seeds · ${pc.fallbacks ?? 0} fallbacks · ${pc.bypasses ?? 0} bypasses · ${pc.evictions ?? 0} evictions · ${kb} KB saved · ${pc.entries ?? 0}/${maxEntries} cursors · ${maxPerOwner} per API key${rejectedText}`,
    `即時統計：${pc.hits ?? 0} 次命中 · ${pc.misses ?? 0} 次未命中 · ${pc.seeds ?? 0} 次播種 · ${pc.fallbacks ?? 0} 次回退 · ${pc.bypasses ?? 0} 次略過 · ${pc.evictions ?? 0} 次淘汰 · 省下 ${kb} KB · 游標 ${pc.entries ?? 0}/${maxEntries} · 每把 API 金鑰上限 ${maxPerOwner}${rejectedText}`,
    `实时统计：${pc.hits ?? 0} 次命中 · ${pc.misses ?? 0} 次未命中 · ${pc.seeds ?? 0} 次播种 · ${pc.fallbacks ?? 0} 次回退 · ${pc.bypasses ?? 0} 次跳过 · ${pc.evictions ?? 0} 次淘汰 · 节省 ${kb} KB · 游标 ${pc.entries ?? 0}/${maxEntries} · 每把 API 密钥上限 ${maxPerOwner}${rejectedText}`,
  );
}
function prefixCacheSecondaryStatsText(pc) {
  if (!pc || typeof pc !== 'object') return '';
  const rejected = pc.commitRejections && typeof pc.commitRejections === 'object' && !Array.isArray(pc.commitRejections)
    ? Object.entries(pc.commitRejections).filter(isSafeCommitRejectionEntry).slice(0, 32).map(([reason, count]) => `${reason} × ${count}`).join(', ')
    : '';
  const rejectedText = rejected ? L(` · commit rejected: ${rejected}`, ` · 寫入被拒：${rejected}`, ` · 写入被拒：${rejected}`) : '';
  return L(
    `Lifecycle: ${pc.seeds ?? 0} seeds · ${pc.fallbacks ?? 0} fallbacks · ${pc.bypasses ?? 0} bypasses · ${pc.evictions ?? 0} evictions${rejectedText}`,
    `生命週期：${pc.seeds ?? 0} 次播種 · ${pc.fallbacks ?? 0} 次回退 · ${pc.bypasses ?? 0} 次略過 · ${pc.evictions ?? 0} 次淘汰${rejectedText}`,
    `生命周期：${pc.seeds ?? 0} 次播种 · ${pc.fallbacks ?? 0} 次回退 · ${pc.bypasses ?? 0} 次跳过 · ${pc.evictions ?? 0} 次淘汰${rejectedText}`,
  );
}
function updateNotice() {
  const result = updates.result;
  return el('div', { id: 'update-notice', hidden: !result?.available || S.route === 'settings', class: 'notice teal' },
    result?.available && link('settings', L('Gateway update available: ', '閘道有新版本：', '网关有新版本：') + 'v' + result.latest + ' →'));
}
async function checkVersion(manual) {
  if (DEMO || updates.busy || !S.authenticated) return;
  const epoch = S.epoch;
  updates.busy = true;
  updates.next = Date.now() + 86400000;
  const paint = () => {
    const saved = captureFocus();
    $('software-update')?.replaceWith(updatePanel());
    $('update-notice')?.replaceWith(updateNotice());
    restoreFocus(saved);
  };
  paint();
  try {
    const result = await api('/updates/check', { method: 'POST', data: { manual } });
    if (epoch === S.epoch) updates.result = result;
  } catch { if (epoch === S.epoch) updates.result = { available: null }; }
  finally { updates.busy = false; if (epoch === S.epoch) paint(); }
}
function updatePanel() {
  const info = updates.result;
  const status = updates.busy ? L('Checking…', '檢查中…', '检查中…')
    : !info ? L('Not checked yet', '尚未檢查', '尚未检查')
    : info.available == null ? L('Check failed. Your installation is unchanged.', '未能取得版本資料，現有版本不受影響。', '无法获取版本信息，现有版本不受影响。')
    : (info.available ? L('New version: ', '有新版本：', '有新版本：') : L('Latest release: ', '最新正式版：', '最新正式版：')) + 'v' + info.latest;
  const installed = versionTag();
  const subtitle = installed ? L('Installed: ', '目前版本：', '当前版本：') + installed : L('Installed version unavailable', '目前無法取得版本資訊', '当前无法获取版本信息');
  return panel(L('Gateway updates', '閘道更新', '网关更新'), subtitle, body(el('div', { class: 'form-stack' },
    el('p', { role: 'status', id: 'update-status' }, status, info?.checkedAt && ' · ' + date(info.checkedAt)),
    el('label', { for: 'auto-version-check', class: 'check-label' }, el('input', { type: 'checkbox', id: 'auto-version-check', checked: updates.auto, disabled: DEMO, onChange: e => {
      updates.auto = e.target.checked; savePref('gemini_check_updates', String(updates.auto));
      if (updates.auto) hooks.maybeAutoRefresh();
    }}), L('Check GitHub daily while this console is open', '開啟管理台期間，每天向 GitHub 檢查一次新版本', '打开管理台期间，每天向 GitHub 检查一次新版本')),
    el('p', { class: 'help' }, L('Checks do not install software or restart the gateway. Wait for active jobs to finish before upgrading.', '只檢查版本，不會自動安裝或重啟。請等所有請求完成後再更新。', '只检查版本，不会自动安装或重启。请等所有请求完成后再更新。')),
    el('div', { class: 'actions' },
      el('a', { class: 'button', target: '_blank', rel: 'noopener noreferrer', href: GITHUB_REPO_URL + '/releases/latest' }, L('Release notes ↗', '版本說明 ↗', '版本说明 ↗')),
      btn(L('Copy Git fetch command', '複製 Git 下載指令', '复制 Git 下载命令'), () => copy('git fetch origin --tags'), { id: 'copy-update-git' }),
      btn(L('Copy GHCR pull command', '複製 Docker 映像檔下載指令', '复制 Docker 镜像下载命令'), () => copy('docker pull ghcr.io/shawtim/gemini-app2api:latest'), { id: 'copy-update-docker' })))),
    btn(L('Check for updates', '檢查更新', '检查更新'), () => checkVersion(true), { id: 'check-version', disabled: DEMO || updates.busy }), { id: 'software-update' });
}
function clearPrefixCache(scope, accountId = '') {
  if (S.prefixCacheBusy) return;
  const isAll = scope === 'all';
  const pc = S.prefixCache;
  const title = isAll
    ? L('Clear all in-memory prefix cache?', '清除所有記憶體前綴重用游標？', '清除所有内存前缀复用游标？')
    : L('Clear prefix cache for this account?', '清除此帳戶的前綴重用游標？', '清除此账户的前缀复用游标？');
  const description = L(
    'Removes in-memory continuation handles only. Active requests continue safely, and subsequent turns fall back to full replay. Google Gemini History is not modified.',
    '只清除記憶體中的續接游標。執行中的請求不會中斷，後續回合會自動改以完整重播，不會修改或刪除 Google Gemini 歷史紀錄。',
    '仅清除内存中的续接游标。运行中的请求不会中断，后续回合会自动改为完整重播，不会修改或删除 Google Gemini 历史记录。',
  );
  const context = isAll
    ? L(`${num(pc?.entries ?? 0)} live RAM entries across all accounts`, `共 ${num(pc?.entries ?? 0)} 筆記憶體游標（所有帳戶）`, `共 ${num(pc?.entries ?? 0)} 条内存游标（所有账户）`)
    : `${accountName(accountId)} · ${accountId}`;
  const confirmLabel = isAll ? L('Clear all', '全部清除', '全部清除') : L('Clear account', '清除此帳戶', '清除此账户');
  confirmDialog(title, description, context, async () => {
    S.prefixCacheBusy = true; S.prefixCacheError = '';
    const epoch = S.epoch;
    try {
      const payload = isAll ? { scope: 'all' } : { scope: 'account', accountId };
      const res = await api('/prefix-cache/clear', { method: 'POST', data: payload });
      if (epoch !== S.epoch || !S.authenticated) return false;
      if (!res || !res.prefixCache || !Array.isArray(res.prefixCache.accounts)) throw { code: 'INVALID_RESPONSE' };
      S.prefixCache = res.prefixCache;
      if (S.overview) {
        const { accounts: _accounts, ...summary } = res.prefixCache;
        S.overview.prefixCache = summary;
      }
      const cleared = finite(res.cleared) ? res.cleared : 0;
      const msg = L(
        `Cleared ${num(cleared)} in-memory handle${cleared === 1 ? '' : 's'}.`,
        `已清除 ${num(cleared)} 筆記憶體游標。`,
        `已清除 ${num(cleared)} 条内存游标。`,
      );
      toast(DEMO ? `${t('demo')} · ${msg}` : msg);
    } finally {
      if (epoch === S.epoch) {
        S.prefixCacheBusy = false;
        if (S.authenticated) hooks.updateContent();
      }
    }
  }, confirmLabel, true);
}
function prefixCachePage() {
  const pc = S.prefixCache;
  if (!pc) {
    return [panel(t('prefix-cache'), null, S.loading
      ? el('div', { class: 'loading' }, t('loading'))
      : empty(L('Prefix cache not loaded', '尚未讀取前綴重用狀態', '尚未加载前缀复用状态'), L('Refresh to inspect live in-memory continuation handles.', '請重新整理以檢視即時記憶體續接游標。', '请刷新以查看实时内存续接游标。')))];
  }
  const idleMin = Math.max(1, Math.round((pc.idleTtlMs ?? 3600000) / 60000));
  const maxAgeMin = Math.max(1, Math.round((pc.maxAgeMs ?? 10800000) / 60000));
  const maxTurns = pc.maxTurnsPerConversation ?? 64;
  const savedKb = (Number(pc.savedWireBytes || 0) / 1024).toFixed(1);
  const rows = Array.isArray(pc.accounts) ? pc.accounts : [];
  const summaryPanel = panel(
    L('In-memory continuation handles', '記憶體續接游標總覽', '内存续接游标总览'),
    L('RAM-only handles per gateway process — automatically cleared on restart.', '僅存於目前閘道程序的記憶體中，重啟後會自動清空。', '仅保存在当前网关进程的内存中，重启后会自动清空。'),
    body(
      el('div', { class: 'row' },
        badge(pc.enabled ? L('Enabled', '已啟用', '已启用') : L('Disabled', '已停用', '已停用'), pc.enabled ? 'teal' : 'amber', true, { id: 'prefix-cache-status-badge' }),
        badge(L('RAM only · cleared on restart', '僅存記憶體 · 重啟自動清空', '仅存内存 · 重启自动清空')),
        !pc.enabled && link('settings', L('Enable in Settings →', '前往設定啟用 →', '前往设置启用 →'), { class: 'button compact quiet' }),
      ),
      el('div', { class: 'metrics', id: 'prefix-cache-metrics' },
        metric(L('Live entries', '目前游標數', '当前游标数'), `${num(pc.entries ?? 0)} / ${num(pc.maxEntries ?? 128)}`, L(`Up to ${num(pc.maxEntriesPerOwner ?? 8)} per API key`, `每把 API 金鑰上限 ${num(pc.maxEntriesPerOwner ?? 8)}`, `每把 API 密钥上限 ${num(pc.maxEntriesPerOwner ?? 8)}`), 'prefix-cache'),
        metric(L('Available', '可重用', '可复用'), num(pc.available ?? 0), L('Idle handles ready for next turn', '閒置游標，可供下一輪重用', '空闲游标，可供下一轮复用'), 'check'),
        metric(L('In use', '使用中', '使用中'), num(pc.leased ?? 0), L('Leased by active requests', '正由執行中請求佔用', '正由运行中请求占用'), 'sessions'),
        metric(L('Hits / Misses', '命中 / 未命中', '命中 / 未命中'), `${num(pc.hits ?? 0)} / ${num(pc.misses ?? 0)}`, L(`${savedKb} KB wire bytes saved`, `省下 ${savedKb} KB 傳輸量`, `节省 ${savedKb} KB 传输量`), 'clock'),
      ),
      el('p', { class: 'help mono', id: 'prefix-cache-summary-stats' }, prefixCacheSecondaryStatsText(pc)),
      el('p', { class: 'help', id: 'prefix-cache-limits' }, L(
        `Idle expiry: ${idleMin} min · Maximum age: ${maxAgeMin} min · Max turns per handle: ${maxTurns}. Clearing handles never interrupts active requests.`,
        `閒置到期：${idleMin} 分鐘 · 最長存活：${maxAgeMin} 分鐘 · 單一游標上限：${maxTurns} 輪。清理游標不會中斷執行中的請求。`,
        `闲置过期：${idleMin} 分钟 · 最长存活：${maxAgeMin} 分钟 · 单个游标上限：${maxTurns} 轮。清理游标不会中断运行中的请求。`,
      )),
    ),
    btn(L('Clear all', '全部清除', '全部清除'), () => clearPrefixCache('all'), { id: 'prefix-cache-clear-all', class: 'danger', disabled: S.prefixCacheBusy || !pc.entries }),
    { id: 'prefix-cache-summary' },
  );
  const accountsPanel = panel(
    L('Live handles by account', '各帳戶即時游標分佈', '各账户实时游标分布'),
    L('Shows active RAM continuation handle counts per account. Prompts, replies, and Google conversation IDs are never exposed.', '僅顯示各帳戶目前的記憶體續接游標數量，不暴露任何提示詞、回覆或 Google 對話識別碼。', '仅显示各账户当前的内存续接游标数量，不暴露任何提示词、回复或 Google 对话标识。'),
    rows.length
      ? table(
        [t('account'), L('Entries', '游標數', '游标数'), L('Available', '可重用', '可复用'), L('In use', '使用中', '使用中'), L('Turns', '累計輪次', '累计轮次'), L('Actions', '操作', '操作')],
        rows.map(row => [
          el('div', { class: 'cell-stack' }, el('strong', {}, accountName(row.accountId)), mono(row.accountId)),
          el('strong', { class: 'number', 'data-prefix-cache-entries': row.accountId }, num(row.entries ?? 0)),
          el('span', { class: 'number', 'data-prefix-cache-available': row.accountId }, num(row.available ?? 0)),
          el('span', { class: 'number', 'data-prefix-cache-leased': row.accountId }, num(row.leased ?? 0)),
          el('span', { class: 'number', 'data-prefix-cache-turns': row.accountId }, num(row.turns ?? 0)),
          btn(L('Clear', '清除', '清除'), () => clearPrefixCache('account', row.accountId), {
            class: 'compact danger',
            'data-action': 'clear-prefix-cache-account',
            'data-id': row.accountId,
            'aria-label': `${L('Clear', '清除', '清除')} ${accountName(row.accountId)}`,
            disabled: S.prefixCacheBusy || !row.entries,
          }),
        ]),
        L('Prefix cache handles by account', '各帳戶前綴重用游標', '各账户前缀复用游标'),
      )
      : empty(L('No accounts in pool', '帳戶池尚無帳戶', '账户池暂无账户'), L('Sign in with a Google account on Accounts to begin routing.', '請先在帳戶頁登入 Google 帳戶以開始路由。', '请先在账户页登录 Google 账户以开始路由。')),
    null,
    { id: 'prefix-cache-accounts' },
  );
  const historyPanel = panel(
    L('Google Gemini History & auto-delete', 'Google Gemini 對話歷史與自動刪除設定', 'Google Gemini 对话历史与自动删除设置'),
    L('Clearing RAM handles here does not modify or delete saved conversations in Google Gemini History.', '在此清除記憶體游標不會修改或刪除 Google Gemini 歷史紀錄中的已儲存對話。', '在此清除内存游标不会修改或删除 Google Gemini 历史记录中的已保存对话。'),
    body(
      el('p', { class: 'help' }, L(
        'Explicit model turns (Neon, Carbon, Helium) are saved in the signed-in Google account’s Gemini History. To automatically expire old chats (for example, after 3 months) or manually clear past activity, configure Google’s native auto-delete policy directly in Gemini Activity. Because the Google account owner can view saved history, this gateway is recommended for personal, self-hosted use on dedicated Google accounts.',
        '明確指定模型（Neon、Carbon、Helium）的對話會保存在所登入 Google 帳戶的 Gemini 歷史紀錄中。如需自動清除舊對話（例如設定為 3 個月自動刪除）或手動清理過往紀錄，請直接前往 Google Gemini 活動頁面設定官方自動刪除期限。由於該 Google 帳戶持有人可檢視已儲存的對話歷史，本閘道建議僅供個人自建自用並搭配專用 Google 帳戶。',
        '明确指定模型（Neon、Carbon、Helium）的对话会保存在所登录 Google 账户的 Gemini 历史记录中。如需自动清除旧对话（例如设为 3 个月自动删除）或手动清理过往记录，请直接前往 Google Gemini 活动页面设置官方自动删除期限。由于该 Google 账户持有人可查看已保存的对话历史，本网关建议仅供个人自建自用并搭配专用 Google 账户。',
      )),
      el('div', { class: 'actions' },
        el('a', {
          id: 'prefix-cache-google-activity-link',
          class: 'button primary',
          href: GEMINI_ACTIVITY_URL,
          target: '_blank',
          rel: 'noopener noreferrer',
          referrerpolicy: 'no-referrer',
        }, L('Manage auto-delete in Google Gemini Activity ↗', '前往 Google Gemini 活動設定自動刪除期限 ↗', '前往 Google Gemini 活动设置自动删除期限 ↗')),
        link('settings', L('Prefix cache settings →', '前綴重用設定 →', '前缀复用设置 →'), { class: 'button quiet' }),
      ),
    ),
    null,
    { id: 'prefix-cache-history-note' },
  );
  return [summaryPanel, accountsPanel, historyPanel];
}

function settingsPage() {
  const settings = S.settings || {}, draft = { ...Object.fromEntries(editableSettings.map(k => [k, settings[k]])), ...(S.draft || {}) };
  const names = {
    timeoutMs: L('Request timeout (ms)', '請求逾時（毫秒）'),
    maxConcurrent: L('Max concurrent requests', '最大同時請求數'),
    maxRequestImages: L('Max images per request (0 = 256)', '單次請求圖片上限（0 = 256）'),
    queueWaitMs: L('Burst queue wait timeout (ms, 0 = off)', '突發排隊等候逾時（毫秒，0 = 關閉）', '突发排队等待超时（毫秒，0 = 关闭）'),
    queueMaxPending: L('Max queued requests (1–32)', '排隊佇列上限（1–32）', '排队队列上限（1–32）'),
    downgradeBackoffRetries: L('Downgrade 429 same-account backoff retries (0–2)', '降級 429 同帳號退避重試次數（0–2）', '降级 429 同账号退避重试次数（0–2）'),
    sessionTtlMs: L('Sticky routing TTL (ms)', '固定路由有效期（毫秒）'),
    maxSessions: L('Max routing sessions', '路由工作階段上限'),
  };
  const changed = (key, value) => { const next = { ...(S.draft || {}) }; if (value === S.settings?.[key]) delete next[key]; else next[key] = value; S.draft = Object.keys(next).length ? next : null; S.settingsSaved = false; $('save-settings').disabled = S.settingsBusy || !settingsDirty(); $('discard-settings').disabled = S.settingsBusy || !S.draft; $('settings-feedback').hidden = true; if ($(`conversion-${key}`)) $(`conversion-${key}`).textContent = readableMilliseconds(value); $('draft-state').textContent = settingsDirty() ? L('Unsaved draft retained when changing pages.', '未儲存草稿會在切換頁面時保留。') : L('No unsaved changes.', '沒有未儲存變更。'); };
  const field = (key, { min = '1', max = '2147483647', help = null, validate = null } = {}) => {
    const describedBy = [key.endsWith('Ms') && `conversion-${key}`, help && `help-${key}`].filter(Boolean).join(' ') || null;
    return el('label', { for: `setting-${key}` }, names[key], el('input', { id: `setting-${key}`, name: key, type: 'number', min, max, step: '1', required: true, value: draft[key] ?? '', disabled: S.settingsBusy, 'aria-describedby': describedBy, onInput: event => { const parsed = event.target.value === '' ? '' : Number(event.target.value); if (validate) event.target.setCustomValidity(validate(parsed) || ''); changed(key, parsed); } }), key.endsWith('Ms') && el('span', { class: 'help setting-conversion', id: `conversion-${key}` }, readableMilliseconds(draft[key])), help && el('span', { class: 'help', id: `help-${key}` }, help));
  };
  const form = el('form', { id: 'settings-form', class: 'form-stack', onSubmit: event => { event.preventDefault(); saveSettings(); } },
    el('fieldset', {}, el('legend', {}, L('Request limits', '請求限制')), el('div', { class: 'form-grid' }, field('timeoutMs'), field('maxConcurrent'), field('maxRequestImages', { min: '0', max: '256', help: L('Default 24 returns HTTP 413 context-overflow before upstream multimodal stalls so clients auto-compact; pure-text 256K sessions are unaffected. Set 0 for the 256 protocol ceiling.', '預設 24；超出上限即刻回傳 HTTP 413 上下文超限，觸發客戶端自動壓縮並避開上游多圖卡死，純文字 256K 不受影響。設 0 使用 256 協議硬上限。', '默认 24；超出上限立刻返回 HTTP 413 上下文超限，触发客户端自动压缩并避开上游多图卡死，纯文本 256K 不受影响。设 0 使用 256 协议硬上限。') }))),
    el('fieldset', {}, el('legend', {}, L('Traffic shaping & burst queueing', '流量整形與突發排隊', '流量整形与突发排队')), el('div', { class: 'form-grid' },
      field('queueWaitMs', { min: '0', max: '90000', validate: v => (v !== '' && Number.isInteger(v) && v !== 0 && (v < 100 || v > 90000)) ? L('Use 0 (disabled) or 100–90000 ms.', '請填寫 0（關閉）或 100–90000 毫秒。', '请填写 0（关闭）或 100–90000 毫秒。') : '', help: L('Default 0 keeps fail-fast HTTP 429. Set 100–90000 ms (e.g. 15000) to hold burst traffic in a bounded FIFO queue until an account or global slot frees up. Applies immediately on save.', '預設 0 維持即時回傳 HTTP 429。設為 100–90000 毫秒（例如 15000）可將突發請求放入有界 FIFO 佇列等候空位，儲存後即時生效。', '默认 0 保持即时返回 HTTP 429。设为 100–90000 毫秒（例如 15000）可将突发请求放入有界 FIFO 队列等待空位，保存后立即生效。') }),
      field('queueMaxPending', { min: '1', max: '32', help: L('Maximum queued requests when burst queueing is enabled (1–32, default 16; also capped at 16 MiB queued payload and 96 active+queued sockets).', '啟用排隊時最多等候請求數（1–32，預設 16；同時受 16 MiB 排隊總量與 96 並行連線預留上限保護）。', '启用排队时最多等待请求数（1–32，默认 16；同时受 16 MiB 排队总量与 96 并行连接预留上限保护）。') }),
      field('downgradeBackoffRetries', { min: '0', max: '2', help: L('Default 0 (off). Set 1–2 to retry transient quota-downgrade 429 (downgradeReason=8) on the same account with 4–9s jittered pacing when no alternative account is available. Hard exhaustion (429) never retries.', '預設 0（關閉）。設為 1–2 時，若無其他可用帳號且遇到瞬時降級 429（downgradeReason=8），會在同帳號持位退避 4–9 秒重試；真正的配額耗盡絕不重試。', '默认 0（关闭）。设为 1–2 时，若无其他可用账号且遇到瞬时降级 429（downgradeReason=8），会在同账号持位退避 4–9 秒重试；真正的配额耗尽绝不重试。') }))),
    el('fieldset', {}, el('legend', {}, L('Sticky routing sessions', '固定路由工作階段')), el('div', { class: 'form-grid' }, field('sessionTtlMs'), field('maxSessions'))),
    el('fieldset', {}, el('legend', {}, L('Remote image URLs', '遠端圖片網址')), el('label', { for: 'setting-allowRemoteImages', class: 'check-label' }, el('input', { id: 'setting-allowRemoteImages', name: 'allowRemoteImages', type: 'checkbox', role: 'switch', checked: draft.allowRemoteImages === true, disabled: S.settingsBusy, 'aria-describedby': 'remote-images-help', onChange: event => changed('allowRemoteImages', event.target.checked) }), L('Allow remote image URLs', '允許遠端圖片 URL')), el('p', { class: 'help', id: 'remote-images-help' }, L('Off by default. When enabled, the gateway downloads public images and uploads them to Google. The image host sees the gateway IP. Public-address, redirect, size and timeout protections always apply. Base64 images are unaffected. Save to apply to new requests; requests already running may finish.', '預設關閉。開啟後，閘道會下載公網圖片並上傳 Google；圖片網站會見到閘道 IP。公網位址、重新導向、大小及逾時保護一直有效。Base64 圖片不受影響。儲存後套用至新請求；已執行的請求可能繼續完成。'))),
    el('fieldset', {}, el('legend', {}, L('MCP endpoint (POST /mcp)', 'MCP 端點（POST /mcp）')), el('label', { for: 'setting-mcpEnabled', class: 'check-label' }, el('input', { id: 'setting-mcpEnabled', name: 'mcpEnabled', type: 'checkbox', role: 'switch', checked: draft.mcpEnabled !== false, disabled: S.settingsBusy, 'aria-describedby': 'mcp-enabled-help', onChange: event => changed('mcpEnabled', event.target.checked) }), L('Enable MCP Streamable HTTP endpoint', '啟用 MCP Streamable HTTP 端點')), el('p', { class: 'help', id: 'mcp-enabled-help' }, L('On by default. Exposes ask_gemini, gemini_search, and gemini_quota at POST /mcp using the same Bearer API keys, Origin allowlist, and multi-account pool. Local image file paths are blocked on HTTP /mcp. Save to apply to new requests; requests already running may finish.', '預設開啟。於 POST /mcp 提供 ask_gemini、gemini_search 與 gemini_quota 工具，共用 Bearer API 金鑰、Origin 白名單及多帳戶路由池；HTTP /mcp 會封鎖本機圖片檔案路徑。儲存後套用至新請求；已執行的請求可能繼續完成。'))),
    el('fieldset', {}, el('legend', {}, L('Native YouTube analysis (native_youtube)', '原生 YouTube 影片分析（native_youtube）', '原生 YouTube 视频分析（native_youtube）')), el('label', { for: 'setting-nativeYoutubeEnabled', class: 'check-label' }, el('input', { id: 'setting-nativeYoutubeEnabled', name: 'nativeYoutubeEnabled', type: 'checkbox', role: 'switch', checked: draft.nativeYoutubeEnabled === true, disabled: S.settingsBusy, 'aria-describedby': 'native-youtube-help native-youtube-risk', onChange: event => changed('nativeYoutubeEnabled', event.target.checked) }), L('Enable Native YouTube video analysis', '啟用原生 YouTube 影片分析', '启用原生 YouTube 视频分析')), el('p', { class: 'help', id: 'native-youtube-help' }, L('Off by default (can also be defaulted via GATEWAY_NATIVE_YOUTUBE=1|0 or set via gemini-gateway native-youtube). Enables native_youtube on /v1/* and gemini_youtube on POST /mcp using Google native youtube_tool. native_search stays temporaryChat: true; explicit gemini-neon/gemini-carbon/gemini-helium turns use persisted (non-temporary) chat because temporaryChat makes upstream ignore the requested mode. Save to apply to new requests.', '預設關閉（亦可透過 GATEWAY_NATIVE_YOUTUBE=1|0 設預設值，或用 gemini-gateway native-youtube 指令控制）。開啟後於 /v1/* 提供 native_youtube 及於 POST /mcp 提供 gemini_youtube；native_search 維持臨時對話（temporaryChat: true）；gemini-neon／gemini-carbon／gemini-helium 等指定模式回合必須使用非臨時對話（會寫入 Gemini 歷史），因為 temporaryChat 會令上游忽略指定模式。儲存後套用至新請求。', '默认关闭（也可通过 GATEWAY_NATIVE_YOUTUBE=1|0 设置默认值，或用 gemini-gateway native-youtube 命令控制）。开启后在 /v1/* 提供 native_youtube 并在 POST /mcp 提供 gemini_youtube；native_search 维持临时对话（temporaryChat: true）；gemini-neon／gemini-carbon／gemini-helium 等指定模式回合必须使用非临时对话（会写入 Gemini 历史），因为 temporaryChat 会让上游忽略指定模式。保存后应用于新请求。')), notice(L('Risk & boundary: Google upstream has no YouTube-only scope — each native_youtube turn temporarily disables temporaryChat with global native tools enabled. The gateway rejects and withholds any response reporting other native tools (502) and runs best-effort DeleteConversation cleanup afterward, but cannot prevent Google server-side from attempting connected personal extensions (e.g. Gmail/Drive) under prompt injection, and a network error during cleanup may leave that conversation in Gemini history (conversationCleanedUp: false). Enable only for trusted callers, or disable personal Workspace extensions / use a dedicated Google account when sharing access.', '風險與邊界：Google 上游協議沒有「僅限 YouTube」權限鎖，每次 native_youtube 回合均須暫時停用 temporaryChat 並開啟全域原生工具。閘道會攔截並扣留任何回報非 YouTube 工具的回應（502），並於結束後盡力以 DeleteConversation 刪除該對話，但無法阻止 Google 伺服器端在遭遇提示詞注入時嘗試存取已連結的個人擴充功能（如 Gmail／Drive）；若刪除時斷網，該回合亦可能殘留於 Gemini 歷史紀錄（conversationCleanedUp: false）。建議只對受信任呼叫端啟用；如需共用存取，請關閉個人 Workspace 擴充功能或改用不含私人資料的獨立帳號。', '风险与边界：Google 上游协议没有“仅限 YouTube”权限锁，每次 native_youtube 回合均须暂时停用 temporaryChat 并开启全局原生工具。网关会拦截并扣留任何回报非 YouTube 工具的响应（502），并在结束后尽力通过 DeleteConversation 删除该对话，但无法阻止 Google 服务器端在遭遇提示词注入时尝试访问已关联的个人扩展（如 Gmail/Drive）；若删除时断网，该回合也可能残留在 Gemini 历史记录中（conversationCleanedUp: false）。建议仅对受信任调用方启用；如需共享访问，请关闭个人 Workspace 扩展或改用不含私人数据的独立账号。'), 'amber', { id: 'native-youtube-risk' })),
    el('fieldset', {}, el('legend', {}, L('Prefix cache (Robin continuation)', '前綴重用（Robin 對話續接）', '前缀复用（Robin 对话续接）')), el('label', { for: 'setting-prefixCacheEnabled', class: 'check-label' }, el('input', { id: 'setting-prefixCacheEnabled', name: 'prefixCacheEnabled', type: 'checkbox', role: 'switch', checked: draft.prefixCacheEnabled === true, disabled: S.settingsBusy, 'aria-describedby': 'prefix-cache-help', onChange: event => changed('prefixCacheEnabled', event.target.checked) }), L('Enable stateless prefix-cache continuation', '啟用無狀態前綴重用續接', '启用无状态前缀复用续接')), S.overview?.prefixCache && el('p', { class: 'help mono', id: 'prefix-cache-stats' }, prefixCacheStatsText(S.overview.prefixCache)), el('div', { class: 'actions' }, link('prefix-cache', [icon('prefix-cache'), L('Inspect & clear live handles →', '檢視與清理即時游標 →', '查看与清理实时游标 →')], { id: 'settings-prefix-cache-link', class: 'button compact quiet' })), el('p', { class: 'help', id: 'prefix-cache-help' }, L('On by default (set GATEWAY_PREFIX_CACHE=0 to opt out; cursor limits tunable at startup via GATEWAY_PREFIX_CACHE_MAX_ENTRIES and GATEWAY_PREFIX_CACHE_MAX_PER_OWNER). Reuses in-memory Robin continuation handles for exact-matching conversation prefixes (note: explicit gemini-neon/gemini-carbon/gemini-helium turns are persisted in the Google account Gemini history; only Auto/mode 6 stay temporaryChat: true) so multi-turn text and prompt-tool sessions send only the new delta and avoid creating a new Gemini history chat on every turn (prompt-payload bytes saved only; no guaranteed proportional drop in weekly quota). Clients remain 100% stateless; structured output (response_format), native search, and native YouTube bypass automatically (and turns adding new media in the delta fall back to full replay, while gemini-auto and text follow-ups after historical media stay eligible), and stale handles fall back seamlessly to full replay. Enabling this option overrides store: false for continuation caching only (store: true still returns HTTP 400): cursors live in RAM only, are isolated per API key, and stay reusable for up to 60 minutes idle or 3 hours total; the prefix cache keeps no retrievable responses. Turning off immediately clears in-memory cursors.', '預設開啟（可透過 GATEWAY_PREFIX_CACHE=0 停用；游標上限可於啟動時以 GATEWAY_PREFIX_CACHE_MAX_ENTRIES 及 GATEWAY_PREFIX_CACHE_MAX_PER_OWNER 調整）。對完全吻合的對話前綴重用記憶體中的 Robin 續接控制碼（注意：gemini-neon／gemini-carbon／gemini-helium 等指定模式回合會寫入 Google 帳戶的 Gemini 歷史；只有 Auto／mode 6 維持 temporaryChat: true），讓多輪文字與工具迴圈只傳送新 Delta 並大幅減少 Gemini 歷史對話堆積（只節省提示內容位元組，不保證每週配額按比例下降）。客戶端維持 100% 無狀態；結構化輸出（response_format）、原生搜尋與原生 YouTube 會自動略過（而新 Delta 夾帶媒體／檔案附件的回合會改用完整重播，gemini-auto 及歷史媒體後的純文字追問則仍可重用），失效控制碼則於首字輸出前無縫回退完整重播。啟用此選項會忽略 store: false，但僅用於續接控制碼（store: true 仍然回傳 HTTP 400）：游標只存於記憶體、按 API 金鑰隔離，最長於閒置 60 分鐘或建立後 3 小時內可重用；此重用機制不會保存任何可供日後檢索的回覆。關閉時會立即清空記憶體游標。', '默认开启（可通过 GATEWAY_PREFIX_CACHE=0 停用；游标上限可在启动时通过 GATEWAY_PREFIX_CACHE_MAX_ENTRIES 和 GATEWAY_PREFIX_CACHE_MAX_PER_OWNER 调整）。对完全匹配的对话前缀复用内存中的 Robin 续接句柄（注意：gemini-neon／gemini-carbon／gemini-helium 等指定模式回合会写入 Google 账户的 Gemini 历史；只有 Auto／mode 6 维持 temporaryChat: true），让多轮文本与工具循环只发送新 Delta 并大幅减少 Gemini 历史对话堆积（仅节省提示内容字节，不保证每周配额按比例下降）。客户端保持 100% 无状态；结构化输出（response_format）、原生搜索与原生 YouTube 会自动跳过（而新 Delta 夹带媒体／文件附件的回合会改用完整重播，gemini-auto 及历史媒体后的纯文本追问仍可复用），失效句柄在首字输出前无缝回退完整重播。启用此选项会忽略 store: false，但仅用于续接句柄（store: true 仍返回 HTTP 400）：游标只保存在内存、按 API 密钥隔离，最长在闲置 60 分钟或创建后 3 小时内可复用；此复用机制不会保存任何可供日后检索的回复。关闭时会立即清空内存游标。'))),
    el('fieldset', {}, el('legend', {}, L('Auto-delete Gemini conversations', '自動刪除 Gemini 對話', '自动删除 Gemini 对话')), el('label', { for: 'setting-autoDeleteConversations', class: 'check-label' }, el('input', { id: 'setting-autoDeleteConversations', name: 'autoDeleteConversations', type: 'checkbox', role: 'switch', checked: draft.autoDeleteConversations !== false, disabled: S.settingsBusy, 'aria-describedby': 'auto-delete-help', onChange: event => changed('autoDeleteConversations', event.target.checked) }), L('Auto-delete retired Gemini conversations (request-triggered, default ON)', '自動刪除已淘汰的 Gemini 對話（請求觸發，預設開啟）', '自动删除已淘汰的 Gemini 对话（请求触发，默认开启）')), S.overview?.prefixCache?.autoCleanup && el('p', { class: 'help mono', id: 'auto-delete-stats' }, L(`Auto-cleanup: ${num(S.overview.prefixCache.autoCleanup.deleted ?? 0)} deleted · ${num(S.overview.prefixCache.autoCleanup.pending ?? 0)} pending · ${num(S.overview.prefixCache.autoCleanup.failed ?? 0)} failed · ${num(S.overview.prefixCache.autoCleanup.skippedActive ?? 0)} skipped active`, `自動清理：已刪除 ${num(S.overview.prefixCache.autoCleanup.deleted ?? 0)} · 待處理 ${num(S.overview.prefixCache.autoCleanup.pending ?? 0)} · 失敗 ${num(S.overview.prefixCache.autoCleanup.failed ?? 0)} · 略過活躍 ${num(S.overview.prefixCache.autoCleanup.skippedActive ?? 0)}`, `自动清理：已删除 ${num(S.overview.prefixCache.autoCleanup.deleted ?? 0)} · 待处理 ${num(S.overview.prefixCache.autoCleanup.pending ?? 0)} · 失败 ${num(S.overview.prefixCache.autoCleanup.failed ?? 0)} · 跳过活跃 ${num(S.overview.prefixCache.autoCleanup.skippedActive ?? 0)}`)), el('p', { class: 'help', id: 'auto-delete-help' }, L('On by default (set GATEWAY_AUTO_DELETE_CONVERSATIONS=0 to opt out). Uses zero background timers: sweeps up to 2 retired conversations per incoming /v1/* request or turn completion when handles expire, get evicted, or finish uncached/failed/aborted. Active cached conversations are never deleted.', '預設開啟（可透過 GATEWAY_AUTO_DELETE_CONVERSATIONS=0 停用）。不使用任何背景計時器，僅於新請求進入或回合結束時觸發清理（每次最多 2 筆），刪除已從前綴重用淘汰、未命中重用或失敗／中斷的非臨時對話；仍在使用中的重用游標對話不會被刪除。', '默认开启（可通过 GATEWAY_AUTO_DELETE_CONVERSATIONS=0 停用）。不使用任何后台定时器，仅在新请求进入或回合结束时触发清理（每次最多 2 条），删除已从前缀缓存淘汰、未命中缓存或失败／中断的非临时对话；仍在使用的缓存对话不会被删除。'))),
    (() => {
      const uaPattern = /^[\x21-\x7e](?:[\x20-\x7e]{0,254}[\x21-\x7e])?$/;
      const validateUa = (raw) => {
        const trimmed = typeof raw === 'string' ? raw.trim() : '';
        if (!trimmed) return '';
        if (trimmed.length > 256 || !uaPattern.test(trimmed)) {
          return L('Use printable ASCII characters only (1–256 chars, no line breaks).', '請僅使用可列印 ASCII 字元（1–256 字元，不可含換行）。', '请仅使用可打印 ASCII 字符（1–256 字符，不可含换行）。');
        }
        return '';
      };
      const effectiveUa = settings.effectiveOutboundUserAgent || settings.outboundUserAgent || 'node';
      const uaErrorEl = el('p', { class: 'help', id: 'outbound-ua-error', hidden: true });
      const uaInput = el('input', {
        id: 'setting-outboundUserAgent',
        name: 'outboundUserAgent',
        type: 'text',
        maxlength: '256',
        autocomplete: 'off',
        autocorrect: 'off',
        autocapitalize: 'none',
        spellcheck: 'false',
        placeholder: effectiveUa,
        value: draft.outboundUserAgent ?? '',
        disabled: S.settingsBusy,
        'aria-invalid': 'false',
        'aria-describedby': 'outbound-ua-help',
        onInput: event => {
          const val = event.target.value;
          event.target.setCustomValidity('');
          if (event.target.getAttribute('aria-invalid') === 'true' && !validateUa(val)) {
            event.target.setAttribute('aria-invalid', 'false');
            event.target.setAttribute('aria-describedby', 'outbound-ua-help');
            uaErrorEl.hidden = true;
            uaErrorEl.textContent = '';
          }
          changed('outboundUserAgent', val.trim());
          if ($('reset-outbound-ua')) $('reset-outbound-ua').disabled = S.settingsBusy || !val.trim();
        },
        onBlur: event => {
          const err = validateUa(event.target.value);
          event.target.setCustomValidity(err);
          event.target.setAttribute('aria-invalid', err ? 'true' : 'false');
          event.target.setAttribute('aria-describedby', err ? 'outbound-ua-help outbound-ua-error' : 'outbound-ua-help');
          uaErrorEl.hidden = !err;
          uaErrorEl.textContent = err;
        },
      });
      return el('fieldset', {},
        el('legend', {}, L('Outbound User-Agent', '對外請求 User-Agent', '对外请求 User-Agent')),
        el('label', { for: 'setting-outboundUserAgent' },
          L('Custom outbound User-Agent (optional)', '自訂對外 User-Agent（可留空）', '自定义对外 User-Agent（可留空）'),
          el('span', { class: 'help', id: 'outbound-ua-help' }, L(`Printable ASCII (1–256 chars, no line breaks). Leave blank to inherit GEMINI_USER_AGENT or default "node". Currently active: ${effectiveUa}. Applies immediately to new outbound Google requests after saving.`, `僅限可列印 ASCII（1–256 字元，不可含換行）。留空則套用 GEMINI_USER_AGENT 或預設值 "node"。目前生效：${effectiveUa}。儲存後立即套用至新的對外 Google 請求。`, `仅限可打印 ASCII（1–256 字符，不可含换行）。留空则使用 GEMINI_USER_AGENT 或默认值 "node"。当前生效：${effectiveUa}。保存后立即应用于新的对外 Google 请求。`)),
          uaInput,
          uaErrorEl,
        ),
        el('div', { class: 'actions' }, btn(L('Reset to default', '恢復預設', '恢复默认'), () => {
          uaInput.value = '';
          uaInput.setCustomValidity('');
          uaInput.setAttribute('aria-invalid', 'false');
          uaInput.setAttribute('aria-describedby', 'outbound-ua-help');
          uaErrorEl.hidden = true;
          uaErrorEl.textContent = '';
          changed('outboundUserAgent', '');
        }, { id: 'reset-outbound-ua', class: 'compact quiet', disabled: S.settingsBusy || !(draft.outboundUserAgent ?? '') })),
      );
    })(),
    el('div', { class: 'capability-fact', id: 'setting-continuation' }, el('strong', {}, L('Opaque continuation: unsupported', '不透明對話續接：不支援')), el('p', { class: 'help' }, L('Read-only capability. Clients replay full history; the gateway does not summarize it. Session limits control local routing, not stored conversations.', '唯讀能力說明。客戶端重播完整歷史，閘道不會另做摘要。工作階段限制僅控制本機路由，並非對話儲存。'))),
    el('p', { class: 'help', id: 'draft-state', role: 'status' }, settingsDirty() ? L('Unsaved draft retained when changing pages.', '未儲存草稿會在切換頁面時保留。') : L('No unsaved changes.', '沒有未儲存變更。')),
    el('div', { class: 'actions' }, el('button', { type: 'submit', id: 'save-settings', class: 'primary', disabled: S.settingsBusy || !settingsDirty() }, S.settingsBusy ? L('Saving…', '儲存中…') : L('Save changes', '儲存變更')), btn(L('Discard draft', '捨棄草稿'), () => { S.draft = null; S.settingsError = ''; S.settingsSaved = false; hooks.updateContent(); $('setting-timeoutMs')?.focus({ preventScroll: true }); }, { id: 'discard-settings', disabled: S.settingsBusy || !S.draft })),
    notice(S.settingsError || (S.settingsSaved ? t('saved') : ''), S.settingsError ? 'rose' : 'teal', { id: 'settings-feedback', role: S.settingsError ? 'alert' : 'status', tabindex: '-1', hidden: !S.settingsError && !S.settingsSaved }));
  const diagnostics = panel(L('Sanitized diagnostics', '已清理的診斷資料'), L('Manual snapshots only; no prompts, raw logs or credentials.', '只會手動讀取快照；不含提示詞、原始日誌或憑證。'), body(el('div', { class: 'form-stack' },
    el('p', { class: 'help', id: 'diagnostics-snapshot' }, S.diagnosticsAt ? L('Read at: ', '讀取時間：') + date(S.diagnosticsAt) : L('Not loaded. No background diagnostic request.', '尚未讀取，不會在背景請求診斷。')),
    el('div', { class: 'actions' }, btn(S.diagnostics ? L('Refresh diagnostics', '重新讀取診斷') : L('Load diagnostics', '讀取診斷資料'), loadDiagnostics, { id: 'load-diagnostics', disabled: Boolean(S.diagnosticsBusy) }), btn([icon('download'), L('Export diagnostics', '匯出診斷資料')], () => download('diagnostics', { demo: DEMO, snapshotAt: S.diagnosticsAt, diagnostics: S.diagnostics }), { id: 'export-diagnostics', disabled: !S.diagnostics })),
    S.diagnostics && fold('diagnostics-details', L('Sanitized diagnostic JSON', '已清理的診斷 JSON'), el('pre', { id: 'diagnostics-output', tabindex: '0' }, JSON.stringify(S.diagnostics, null, 2)), S.diagnosticsOpen), S.diagnosticsError && notice(S.diagnosticsError, 'rose', { role: 'alert' }))));
  return [updatePanel(), panel(L('Resource limits', '資源限制'), L('Changes apply only when saved.', '儲存後才會套用變更。'), body(form)), fold('advanced', L('Advanced', '進階'), el('div', { class: 'stack' }, el('div', { class: 'advanced-links' }, ['models', 'prefix-cache', 'requests', 'sessions', 'playground', 'overview'].map(navLink)), btn(L('Reload saved admin data', '重新載入已儲存管理資料'), () => hooks.refresh(), { id: 'refresh' }), el('p', { class: 'help' }, L('Reloads local records only; use Refresh all on Accounts to read Google usage.', '只重新載入本機紀錄；請在帳戶頁按「全部更新」查詢 Google 用量。')), panel(L('Runtime facts', '執行環境資料'), null, body(definition([[L('Version', '版本'), S.overview.version], [L('Transport', '傳輸'), mono(S.overview.mode)], [L('Tool protocol', '工具協議'), mono(S.overview.toolProtocol)], [L('MCP endpoint', 'MCP 端點'), settings.mcpEnabled === false ? L('Disabled', '已停用') : mono(gatewayMcpUrl())], [L('Native YouTube', '原生 YouTube'), settings.nativeYoutubeEnabled === true ? L('Enabled', '已啟用') : L('Disabled', '已停用')], [L('Prefix cache', '前綴重用', '前缀复用'), settings.prefixCacheEnabled === true ? L('Enabled', '已啟用', '已启用') : L('Disabled', '已停用', '已停用')], [L('Auto-delete conversations', '自動刪除對話', '自动删除对话'), settings.autoDeleteConversations !== false ? L('Enabled', '已啟用', '已启用') : L('Disabled', '已停用', '已停用')], [L('Burst queueing', '突發排隊', '突发排队'), settings.queueWaitMs > 0 ? mono(`${settings.queueWaitMs} ms · max ${settings.queueMaxPending ?? 16}`) : L('Disabled', '已停用', '已停用')], [L('Downgrade backoff', '降級退避重試', '降级退避重试'), settings.downgradeBackoffRetries > 0 ? mono(`${settings.downgradeBackoffRetries}x`) : L('Disabled', '已停用', '已停用')], [L('Outbound User-Agent', '對外 User-Agent', '对外 User-Agent'), mono(settings.effectiveOutboundUserAgent || settings.outboundUserAgent || 'node')], [L('Bind host', '綁定位址'), mono(settings.host)], [L('Port', '連接埠'), mono(settings.port)], [L('Maximum body size', '請求內容大小上限'), finite(settings.maxBodyBytes) ? `${num(settings.maxBodyBytes)} bytes` : L('Not supplied', '未提供')]]))), diagnostics), false, { class: 'panel advanced-area' })];
}
function settingsDirty() { return Boolean(S.draft && Object.keys(S.draft).some(key => editableSettings.includes(key) && S.draft[key] !== S.settings?.[key])); }
async function saveSettings() {
  if (S.settingsBusy || !settingsDirty() || !$('settings-form').reportValidity()) return;
  S.settingsBusy = true; S.settingsError = ''; S.settingsSaved = false; const epoch = S.epoch;
  const payload = Object.fromEntries(Object.keys(S.draft).filter(key => editableSettings.includes(key) && S.draft[key] !== S.settings?.[key]).map(key => [key, S.draft[key]])); hooks.updateContent();
  try { const updated = await api('/settings', { method: 'PATCH', data: payload }); if (epoch !== S.epoch) return; S.settings = updated && typeof updated === 'object' ? { ...S.settings, ...updated } : { ...S.settings, ...payload }; S.overview.settings = S.settings; S.draft = null; S.settingsSaved = true; toast(t('saved')); }
  catch (error) { if (epoch === S.epoch) S.settingsError = safeError(error); }
  finally { S.settingsBusy = false; if (epoch === S.epoch && S.authenticated) { hooks.updateContent(); if (S.route === 'settings' && (S.settingsSaved || S.settingsError)) $('settings-feedback')?.focus({ preventScroll: true }); } }
}
function sanitizeDiagnostics(value, depth = 0) {
  if (depth > 8) return '[omitted]';
  if (Array.isArray(value)) return value.slice(0, 100).map(v => sanitizeDiagnostics(v, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).flatMap(([key, v]) => {
    if (key === 'commitRejections') {
      // Fixed reason tokens such as no_handle / handle_too_large are kept as positive
      // integer counters (the handle redaction below would drop them); anything else
      // about this key is dropped outright rather than recursed into.
      if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
      return [[key, Object.fromEntries(Object.entries(v).filter(isSafeCommitRejectionEntry).slice(0, 32))]];
    }
    if (/secret|token|password|email|authorization|cookie|csrf|prompt|message|content|reply|responsebody|raw|log|credential|url|link|code_verifier|handle/i.test(key)) return [];
    return [[key, sanitizeDiagnostics(v, depth + 1)]];
  }));
  if (typeof value === 'string') return /https?:|@|Bearer\s|sk-|gsk_|AIza/i.test(value) ? '[redacted]' : value.slice(0, 500);
  return value;
}
async function loadDiagnostics() {
  if (S.diagnosticsBusy) return; S.diagnosticsBusy = true; S.diagnosticsError = ''; const epoch = S.epoch; hooks.updateContent();
  try { const result = await api('/diagnostics'); if (epoch !== S.epoch) return; S.diagnostics = sanitizeDiagnostics(result); S.diagnosticsAt = new Date().toISOString(); S.diagnosticsOpen = true; S.folds['diagnostics-details'] = true; }
  catch (error) { if (epoch === S.epoch) S.diagnosticsError = safeError(error); }
  finally { S.diagnosticsBusy = false; if (epoch === S.epoch && S.authenticated) hooks.updateContent(); }
}

hooks.bottomDeck = bottomDeck;

export {
  overviewModelTelemetry,
  overviewPage,
  presetSnippetText,
  bottomDeck,
  sessionsPage,
  requestMetadata,
  filteredRequests,
  requestsPage,
  exportRequests,
  inspectRequest,
  snippet,
  modelsPage,
  playgroundPage,
  copyApiKey,
  toggleRevealKey,
  keysPage,
  prefixCacheStatsText,
  updateNotice,
  checkVersion,
  prefixCachePage,
  settingsPage,
  settingsDirty,
  sanitizeDiagnostics,
};
