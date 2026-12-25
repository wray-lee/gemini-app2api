'use strict';

import { L, t } from './i18n.js';
import {
  $,
  DEMO,
  createRequestFilters,
  S,
  el,
  icon,
  btn,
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
  definition,
  select,
  fold,
  copy,
  download,
  captureFocus,
  restoreFocus,
  accountName,
  KNOWN_REQUEST_PATHS,
  normalizeKnownRequestPath,
  closeDialog,
  openDialog,
  hooks,
} from './state.js';
import { upstreamErrorView } from './accounts.js';

const ANTHROPIC_MESSAGE_PATHS = ['/v1/messages', '/v1/messages/count_tokens'];

function isSafeCommitRejectionEntry([reason, count]) {
  return (
    /^[a-z_]{1,40}$/.test(reason) &&
    reason !== '__proto__' && reason !== 'prototype' && reason !== 'constructor' &&
    typeof count === 'number' && Number.isSafeInteger(count) && count > 0
  );
}

const REDACT_STRING_RE = /https?:|@|Bearer\s|sk-|gsk_|AIza|ya29\.|1\/\/|GOCSPX-/i;
const REDACT_KEY_RE = /secret|token|password|email|authorization|cookie|csrf|prompt|message|content|reply|responsebody|raw|log|credential|url|link|code_verifier|handle|accountid|sessionid|previousrequestid|^outbounduseragent$|^effectiveoutbounduseragent$/i;

function sanitizeDiagnostics(value, depth = 0) {
  if (depth > 8) return '[omitted]';
  if (Array.isArray(value)) return value.slice(0, 100).map(v => sanitizeDiagnostics(v, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).flatMap(([key, v]) => {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') return [];
    if (key === 'commitRejections') {
      // Fixed reason tokens such as no_handle / handle_too_large are kept as positive
      // integer counters (the handle redaction below would drop them); anything else
      // about this key is dropped outright rather than recursed into.
      if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
      return [[key, Object.fromEntries(Object.entries(v).filter(isSafeCommitRejectionEntry).slice(0, 32))]];
    }
    if (key === 'prefixCache' && v && typeof v === 'object' && !Array.isArray(v)) {
      const { accounts: _omitAccounts, ...rest } = v;
      return [[key, sanitizeDiagnostics(rest, depth + 1)]];
    }
    if (REDACT_KEY_RE.test(key)) return [];
    return [[key, sanitizeDiagnostics(v, depth + 1)]];
  }));
  if (typeof value === 'string') return REDACT_STRING_RE.test(value) ? '[redacted]' : value.slice(0, 500);
  return value;
}

function formatRedactedBugReport(diag, snapshotAt = null) {
  const safe = sanitizeDiagnostics(diag || {});
  const rt = safe.runtime || {};
  const acc = safe.accountSummary || safe.accountCounts || {};
  const m = safe.metrics || {};
  const pc = safe.prefixCache || {};
  const byTier = acc.byTier && typeof acc.byTier === 'object'
    ? Object.entries(acc.byTier).map(([k, v]) => `${v} ${k}`).join(', ')
    : '';
  const summaryLines = [
    '### Gateway Diagnostics (Redacted)',
    `- **Version**: \`${safe.version || 'unknown'}\` (\`${safe.mode || 'unknown'}\` / \`${safe.toolProtocol || 'unknown'}\`)`,
    rt.nodeVersion
      ? `- **Runtime**: Node \`${rt.nodeVersion}\` (\`${rt.platform || '?'}/${rt.arch || '?'}\`)${finite(safe.uptimeSeconds) ? ` · uptime ${safe.uptimeSeconds}s` : ''}`
      : null,
    `- **Accounts**: ${acc.total ?? safe.counts?.accounts ?? '?'} total${acc.routable != null ? ` · ${acc.routable} routable` : acc.ready != null ? ` · ${acc.ready} ready` : ''}${byTier ? ` (${byTier})` : ''}`,
    m.requests != null
      ? `- **Metrics**: ${m.requests} req · ${m.errors ?? 0} errors · P50 ${m.p50Ms ?? 0}ms / P95 ${m.p95Ms ?? 0}ms`
      : null,
    pc.enabled !== undefined
      ? `- **Prefix cache**: ${pc.enabled ? 'enabled' : 'disabled'} (hits ${pc.hits ?? 0}, misses ${pc.misses ?? 0}, bypasses ${pc.bypasses ?? 0})`
      : null,
    Array.isArray(safe.recentErrors) && safe.recentErrors.length
      ? `- **Recent errors**: ${safe.recentErrors.slice(0, 5).map(e => `${e.status ?? '?'} \`${e.errorCode || 'UNKNOWN'}\` (${e.model || '?'} ${e.path || ''})`.trim()).join('; ')}`
      : null,
    snapshotAt ? `- **Snapshot at**: \`${snapshotAt}\`` : null,
  ].filter(Boolean);

  return [
    ...summaryLines,
    '',
    '<details>',
    '<summary>Sanitized diagnostics JSON</summary>',
    '',
    '```json',
    JSON.stringify(safe, null, 2),
    '```',
    '</details>',
  ].join('\n');
}

function formatSingleRequestBugReport(r, original = null) {
  const { id: _id, accountId: _acc, ...safeMeta } = requestMetadata(r || {});
  const safeReq = sanitizeDiagnostics(safeMeta);
  const payload = {
    version: S.overview?.version || 'unknown',
    request: safeReq,
    ...(original?.nativeEvidence ? { nativeEvidence: sanitizeDiagnostics(original.nativeEvidence) } : {}),
  };
  return [
    '### Single Request Diagnostics (Redacted)',
    `- **Outcome**: HTTP \`${safeReq.status ?? '?'}\` · \`${safeReq.errorCode || 'OK'}\` · model \`${safeReq.model || '?'}\` · endpoint \`${safeReq.path || '?'}\`${finite(safeReq.durationMs) ? ` · ${safeReq.durationMs}ms` : ''}`,
    '',
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
  ].join('\n');
}

function requestMetadata(r) {
  const result = {}; // Explicit allowlist: never include messages, URLs, payloads or arbitrary error text.
  for (const key of ['id', 'at', 'path', 'model', 'accountId', 'status', 'durationMs', 'errorCode', 'outputIncomplete', 'toolCalls', 'continued', 'prefixCacheStatus', 'prefixCacheBypassReason', 'prefixCacheCommitRejection', 'cancellationSource', 'providerAttempts']) {
    const value = r[key];
    if (['number', 'boolean'].includes(typeof value) || value === null) result[key] = value;
    else if (typeof value === 'string') {
      if (key === 'path') {
        const cleanPath = normalizeKnownRequestPath(value);
        result[key] = KNOWN_REQUEST_PATHS.includes(cleanPath) ? cleanPath : '[other endpoint]';
      }
      else if (key === 'errorCode') result[key] = /^[A-Z0-9_]{1,64}$/.test(value) ? value : '[redacted]';
      else if (key === 'prefixCacheStatus') result[key] = ['hit', 'miss', 'seed', 'bypass', 'fallback', 'disabled'].includes(value) ? value : '[redacted]';
      else if (key === 'prefixCacheBypassReason' || key === 'prefixCacheCommitRejection' || key === 'cancellationSource') result[key] = /^[a-z_]{1,40}$/.test(value) && value !== '__proto__' && value !== 'prototype' && value !== 'constructor' ? value : '[redacted]';
      else result[key] = REDACT_STRING_RE.test(value) ? '[redacted]' : value.slice(0, 160);
    }
  }
  return result;
}

function requestOutcome(r) {
  const code = Number(r?.status);
  if (Number.isFinite(code) && code >= 400) return 'error';
  if (r?.outputIncomplete === true || Boolean(r?.errorCode)) return 'incomplete';
  if (Number.isFinite(code) && code >= 200 && code < 400) return 'success';
  return 'unknown';
}

function matchesStatusFilter(r, filter) {
  if (!filter) return true;
  const code = Number(r?.status);
  const outcome = requestOutcome(r);
  if (filter === 'errors') return outcome === 'error' || outcome === 'incomplete';
  if (filter === 'success') return outcome === 'success';
  if (!Number.isFinite(code)) return false;
  if (filter === '429') return code === 429;
  if (filter === '4xx') return code >= 400 && code < 500;
  if (filter === '5xx') return code >= 500 && code < 600;
  return true;
}

function parseTimestampMs(at) {
  if (typeof at === 'number' && Number.isFinite(at)) return at;
  if (typeof at === 'string' && at) {
    const ms = Date.parse(at);
    if (Number.isFinite(ms)) return ms;
  }
  return -Infinity;
}

function matchesPrefixCacheFilter(r, filter) {
  if (!filter) return true;
  if (filter === 'hit') return r.continued === true || r.prefixCacheStatus === 'hit';
  return r.prefixCacheStatus === filter;
}

function matchesEndpointFilter(r, filter) {
  if (!filter) return true;
  if (filter === 'messages' || filter === '/v1/messages') return ANTHROPIC_MESSAGE_PATHS.includes(r.path);
  if (filter === 'v1beta' || filter === '/v1beta/models') return typeof r.path === 'string' && r.path.startsWith('/v1beta/models');
  return r.path === filter;
}

function filteredRequests() {
  const f = S.filters, q = (f.query || '').trim().toLowerCase();
  const rows = (S.overview?.requests || []).map((raw, index) => ({ r: requestMetadata(raw), index })).filter(({ r }) => {
    if (q) {
      const hay = `${r.id || ''} ${r.path || ''} ${r.model || ''} ${r.accountId || ''} ${accountName(r.accountId)} ${r.errorCode || ''} ${r.prefixCacheStatus || ''} ${r.prefixCacheBypassReason || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (!matchesStatusFilter(r, f.status)) return false;
    if (f.model && r.model !== f.model) return false;
    if (f.account && r.accountId !== f.account) return false;
    if (!matchesEndpointFilter(r, f.endpoint)) return false;
    if (!matchesPrefixCacheFilter(r, f.prefixCache)) return false;
    return true;
  });
  if (f.sort === 'slowest') {
    return rows.sort((a, b) => ((finite(b.r.durationMs) ? b.r.durationMs : -1) - (finite(a.r.durationMs) ? a.r.durationMs : -1)) || (a.index - b.index)).map(x => x.r);
  }
  if (f.sort === 'fastest') {
    return rows.sort((a, b) => ((finite(a.r.durationMs) ? a.r.durationMs : Infinity) - (finite(b.r.durationMs) ? b.r.durationMs : Infinity)) || (a.index - b.index)).map(x => x.r);
  }
  return rows.sort((a, b) => (parseTimestampMs(b.r.at) - parseTimestampMs(a.r.at)) || (a.index - b.index)).map(x => x.r);
}

function prefixCacheBadge(r) {
  if (r.continued === true || r.prefixCacheStatus === 'hit') {
    return badge(L('Prefix hit', '前綴命中', '前缀命中'), 'teal');
  }
  if (r.prefixCacheStatus === 'fallback') {
    return badge(L('Prefix fallback', '前綴回退', '前缀回退'), 'amber');
  }
  if (r.prefixCacheStatus === 'bypass') {
    const label = r.prefixCacheBypassReason
      ? L(`Bypass (${r.prefixCacheBypassReason})`, `略過 (${r.prefixCacheBypassReason})`, `跳过 (${r.prefixCacheBypassReason})`)
      : L('Prefix bypass', '前綴略過', '前缀跳过');
    return badge(label, '');
  }
  if (r.prefixCacheStatus === 'seed') {
    return badge(L('Prefix seed', '前綴建立', '前缀建立'), '');
  }
  return null;
}

function requestsTable(requests) {
  return table([L('Request / time', '請求／時間'), t('model'), t('account'), t('status'), t('latency'), L('Details', '詳細資料')], requests.map(raw => {
    const r = requestMetadata(raw);
    const outcome = requestOutcome(r);
    const statusTone = outcome === 'error' ? 'rose' : outcome === 'incomplete' ? 'amber' : outcome === 'success' ? 'teal' : '';
    const pcBadge = prefixCacheBadge(r);
    return [
      el('div', {}, mono(r.id), el('span', { class: 'subline' }, date(r.at, true))),
      el('div', {}, mono(r.model), el('span', { class: 'subline mono' }, r.path)),
      accountName(r.accountId),
      el('div', {},
        badge(r.status ?? '—', statusTone),
        outcome === 'incomplete' && el('span', { class: 'subline' }, badge(L('Incomplete', '不完整', '不完整'), 'amber')),
        pcBadge && el('span', { class: 'subline' }, pcBadge),
        r.errorCode && el('span', { class: 'subline mono request-error-code' }, r.errorCode)),
      mono(duration(r.durationMs)),
      btn(L('Inspect', '檢視'), () => inspectRequest(r), { class: 'compact quiet', 'data-request-id': r.id, 'aria-label': `${L('Inspect', '檢視', '查看')} ${r.id || ''}`.trim() }),
    ];
  }), L('Request metadata', '請求中繼資料'));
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
  const baseEndpoints = [
    ['/v1/models', '/v1/models'],
    ['/v1/chat/completions', '/v1/chat/completions'],
    ['/v1/responses', '/v1/responses'],
    ['messages', '/v1/messages'],
    ['v1beta', '/v1beta/models'],
    ['/v1/images/generations', '/v1/images/generations'],
    ['/v1/music/generations', '/v1/music/generations'],
    ['/v1/videos/generations', '/v1/videos/generations'],
    ['/mcp', '/mcp'],
  ];
  const baseLabels = new Set(baseEndpoints.map(([, label]) => label));
  const extraEndpoints = [...new Set((o.requests || []).map(r => requestMetadata(r).path).filter(p => p && !baseLabels.has(p)))].map(p => [p, p]);
  return [panel(L('Request explorer', '請求檢視器'), L('Latest returned sample only. Export includes all matching rows, not just this page.', '只顯示最近回傳的樣本。匯出包含所有符合的紀錄，並非只有此頁。'), [el('search', { class: 'filterbar' },
    el('label', { for: 'request-search', class: 'search' }, L('Search metadata', '搜尋中繼資料'), el('input', { type: 'search', id: 'request-search', autocorrect: 'off', autocapitalize: 'none', spellcheck: 'false', value: f.query, placeholder: L('Request ID, account, path, error…', '請求識別碼、帳戶、路徑、錯誤…', '请求 ID、账号、路径、错误…'), onInput: e => changed('query', e.target.value) })),
    el('label', { for: 'request-status' }, t('status'), select('request-status', [
      ['', L('All outcomes', '所有結果')],
      ['errors', L('Errors (4xx / 5xx)', '錯誤 (4xx／5xx)')],
      ['429', L('Rate limit (429)', '限流／配額 (429)', '限流／配额 (429)')],
      ['4xx', L('Client errors (4xx)', '客戶端錯誤 (4xx)', '客户端错误 (4xx)')],
      ['5xx', L('Server errors (5xx)', '上游／伺服器錯誤 (5xx)', '上游／服务器错误 (5xx)')],
      ['success', L('Success (2xx / 3xx)', '成功 (2xx／3xx)')],
    ], f.status, value => changed('status', value))),
    el('label', { for: 'request-model' }, t('model'), select('request-model', [['', L('All models', '所有模型')], ...[...new Set([...(o.models || []), ...o.requests.map(r => r.model).filter(Boolean)])].map(m => [m, m])], f.model, value => changed('model', value))),
    el('label', { for: 'request-account' }, t('account'), select('request-account', [['', L('All accounts', '所有帳戶')], ...(S.accounts || []).map(a => [a.id, a.label || a.id])], f.account, value => changed('account', value))),
    el('label', { for: 'request-endpoint' }, L('Endpoint', '端點', '端点'), select('request-endpoint', [['', L('All endpoints', '所有端點', '所有端点')], ...baseEndpoints, ...extraEndpoints], f.endpoint === '/v1/messages' ? 'messages' : f.endpoint === '/v1beta/models' ? 'v1beta' : (f.endpoint || ''), value => changed('endpoint', value))),
    el('label', { for: 'request-prefix-cache' }, L('Prefix cache', '前綴重用', '前缀复用'), select('request-prefix-cache', [
      ['', L('All prefix states', '所有前綴狀態', '所有前缀状态')],
      ['hit', L('Prefix hit', '前綴命中', '前缀命中')],
      ['seed', L('Seeded', '已建立', '已建立')],
      ['miss', L('Miss', '未命中', '未命中')],
      ['fallback', L('Fallback', '已回退', '已回退')],
      ['bypass', L('Bypassed', '已略過', '已跳过')],
      ['disabled', L('Disabled', '已停用', '已停用')],
    ], f.prefixCache || '', value => changed('prefixCache', value))),
    el('label', { for: 'request-sort' }, L('Sort', '排序', '排序'), select('request-sort', [
      ['newest', L('Newest first', '最新優先', '最新优先')],
      ['slowest', L('Slowest first', '最慢優先', '最慢优先')],
      ['fastest', L('Fastest first', '最快優先', '最快优先')],
    ], f.sort || 'newest', value => changed('sort', value)))),
    el('span', { id: 'request-count-live', class: 'sr-only', role: 'status', 'aria-live': 'polite' }),
    el('div', { id: 'request-results', tabindex: '-1' }, requestResults())]), notice(L('Privacy by design: local admin views and exports contain no prompts, replies, tool arguments, tokens, or OAuth links. However, explicit models (Neon, Carbon, Helium) still save chats in the Google account according to its Gemini History settings (and are auto-deleted when retired if Auto-delete is enabled in Settings).', '私隱優先：本機管理畫面及匯出不包含提示詞、回覆、工具參數、憑證或 OAuth 連結。但明確指定模型（Neon、Carbon、Helium）仍會依該 Google 帳戶的 Gemini 對話記錄設定保存對話（若已在設定啟用自動刪除，會在對話淘汰時自動刪除）。', '隐私优先：本地管理页面及导出不包含提示词、回复、工具参数、凭据或 OAuth 链接。但明确指定模型（Neon、Carbon、Helium）仍会按该 Google 账户的 Gemini 历史记录设置保存对话（若已在设置中启用自动删除，会在对话淘汰时自动删除）。'))];
}

function repaintRequests(focusId) { const saved = captureFocus(); $('request-results')?.replaceChildren(requestResults()); if (focusId) $(focusId)?.focus({ preventScroll: true }); else restoreFocus(saved); }

function clearRequestFilter(key) {
  const ids = { query: 'request-search', status: 'request-status', model: 'request-model', account: 'request-account', endpoint: 'request-endpoint', prefixCache: 'request-prefix-cache', sort: 'request-sort' };
  const defaults = createRequestFilters(S.filters?.size || 10);
  for (const name of Object.keys(ids)) {
    if (!key || key === name) {
      S.filters[name] = defaults[name];
      if ($(ids[name])) $(ids[name]).value = defaults[name];
    }
  }
  S.filters.page = 1;
  repaintRequests(key ? ids[key] : 'request-search');
}

function requestSummaryStrip(rows) {
  if (!rows.length) return null;
  const errors = rows.filter(r => { const o = requestOutcome(r); return o === 'error' || o === 'incomplete'; }).length;
  const hits = rows.filter(r => r.continued === true || r.prefixCacheStatus === 'hit').length;
  const durations = rows.map(r => r.durationMs).filter(v => finite(v) && v >= 0).sort((a, b) => a - b);
  const p50 = durations.length ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.5))] : null;
  const p95 = durations.length ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))] : null;
  return el('div', { class: 'request-summary-bar', id: 'request-summary' },
    el('span', {}, L(`${num(rows.length)} matched`, `符合 ${num(rows.length)} 筆`, `匹配 ${num(rows.length)} 条`)),
    el('span', { class: errors > 0 ? 'summary-warn' : '' }, L(`${num(errors)} errors`, `${num(errors)} 筆錯誤`, `${num(errors)} 条错误`)),
    el('span', { class: hits > 0 ? 'summary-ok' : '' }, L(`${num(hits)} prefix hits`, `${num(hits)} 次前綴命中`, `${num(hits)} 次前缀命中`)),
    p50 !== null && el('span', { class: 'mono' }, `P50 ${duration(p50)} · P95 ${duration(p95)}`));
}

function requestResults() {
  const rows = filteredRequests(), f = S.filters, pages = Math.max(1, Math.ceil(rows.length / f.size)); f.page = Math.min(f.page, pages);
  const active = ['query', 'status', 'model', 'account', 'endpoint', 'prefixCache'].filter(key => Boolean(f[key]));
  if (f.sort && f.sort !== 'newest') active.push('sort');
  const labels = {
    query: L('Search', '搜尋'),
    status: t('status'),
    model: t('model'),
    account: t('account'),
    endpoint: L('Endpoint', '端點', '端点'),
    prefixCache: L('Prefix cache', '前綴重用', '前缀复用'),
    sort: L('Sort', '排序', '排序'),
  };
  const statusLabels = {
    errors: L('Errors (4xx / 5xx)', '錯誤 (4xx／5xx)', '错误 (4xx / 5xx)'),
    '429': L('Rate limit (429)', '限流／配額 (429)', '限流／配额 (429)'),
    '4xx': L('Client errors (4xx)', '客戶端錯誤 (4xx)', '客户端错误 (4xx)'),
    '5xx': L('Server errors (5xx)', '上游／伺服器錯誤 (5xx)', '上游／服务器错误 (5xx)'),
    success: L('Success (2xx / 3xx)', '成功 (2xx／3xx)', '成功 (2xx / 3xx)'),
  };
  const cacheLabels = {
    hit: L('Prefix hit', '前綴命中', '前缀命中'),
    seed: L('Seeded', '已建立', '已建立'),
    miss: L('Miss', '未命中', '未命中'),
    fallback: L('Fallback', '已回退', '已回退'),
    bypass: L('Bypassed', '已略過', '已跳过'),
    disabled: L('Disabled', '已停用', '已停用'),
  };
  const sortLabels = {
    newest: L('Newest first', '最新優先', '最新优先'),
    slowest: L('Slowest first', '最慢優先', '最慢优先'),
    fastest: L('Fastest first', '最快優先', '最快优先'),
  };
  const chipValue = key => key === 'account' ? accountName(f.account)
    : key === 'status' ? (statusLabels[f.status] || f.status)
    : key === 'endpoint' && f.endpoint === 'messages' ? '/v1/messages'
    : key === 'endpoint' && f.endpoint === 'v1beta' ? '/v1beta/models'
    : key === 'prefixCache' ? (cacheLabels[f.prefixCache] || f.prefixCache)
    : key === 'sort' ? (sortLabels[f.sort] || f.sort)
    : f[key];
  const sortNote = f.sort && f.sort !== 'newest' ? ` · ${sortLabels[f.sort]}` : '';
  const countText = L(`${rows.length} matching / ${S.overview.requests.length} returned · page ${f.page} of ${pages}`, `符合 ${rows.length} 筆／已回傳 ${S.overview.requests.length} 筆 · 第 ${f.page}／${pages} 頁`) + sortNote;
  announceRequestCount(countText);
  const chips = active.length > 0 && el('div', { class: 'filter-chips', 'aria-label': L('Active filters', '生效篩選') }, active.map(key => btn(`${labels[key]}: ${chipValue(key)} ×`, () => clearRequestFilter(key), { id: `clear-request-${key}`, 'aria-label': L('Clear ', '清除') + labels[key] })), btn(L('Clear all filters', '清除全部篩選'), () => clearRequestFilter(), { id: 'clear-request-filters' }));
  return el('div', {}, chips, requestSummaryStrip(rows), rows.length ? requestsTable(rows.slice((f.page - 1) * f.size, f.page * f.size)) : el('div', {}, empty(S.overview.requests.length ? t('noMatch') : L('No requests observed yet', '尚未觀察到請求'), S.overview.requests.length ? L('Clear a filter to see the returned sample.', '清除篩選以查看已回傳樣本。') : L('Run a normal request from your configured client, then refresh. This page does not generate requests.', '請在已設定的客戶端發出正常請求，再重新整理。此頁不會生成請求。')), active.length > 0 && btn(L('Clear filters', '清除篩選'), () => clearRequestFilter(), { class: 'empty-clear' })),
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
  const outcome = requestOutcome(r);
  const failed = outcome === 'error' || outcome === 'incomplete', succeeded = outcome === 'success';
  const badgeTone = outcome === 'error' ? 'rose' : outcome === 'incomplete' ? 'amber' : succeeded ? 'teal' : '';
  openDialog(L('Request details', '請求詳細資料'), L('Recorded outcome first. Original evidence and safe metadata are available below; unknown causes are not inferred.', '先顯示已記錄結果，下方提供原始證據及安全中繼資料；不會推斷未知原因。'), el('div', { class: 'form-stack' },
    el('div', { class: 'request-outcome' }, badge(r.status ?? t('unknown'), badgeTone), outcome === 'incomplete' && badge(L('Incomplete', '不完整', '不完整'), 'amber'), mono(r.errorCode || (succeeded ? L('Recorded success', '已記錄成功') : L('No error code supplied', '未提供錯誤碼')))),
    definition([[L('Endpoint', '端點'), mono(r.path)], [t('model'), mono(r.model)], [t('account'), accountName(r.accountId)], [t('time'), date(r.at)], [t('latency'), duration(r.durationMs)]]),
    failed && requestRecovery(r),
    fold('request-metadata-details', L('Safe request metadata', '安全請求中繼資料'), el('pre', { tabindex: '0' }, JSON.stringify(r, null, 2))),
    original.nativeEvidence && fold('request-provider-details', L('Native verification & output diagnostics', '原生驗證與輸出診斷'), upstreamErrorView(original.nativeEvidence, r.status)),
    el('div', { class: 'actions' },
      btn([icon('copy'), L('Copy redacted bug report', '複製脫敏除錯報告', '复制脱敏排错报告')], () => copy(formatSingleRequestBugReport(r, original)), { id: 'copy-request-bug-report' }),
      btn([icon('download'), L('Export this request', '匯出此請求')], () => download('request', { schema: 'admin-request-metadata-v1', request: r }), { id: 'export-one-request' }))), null);
}

export {
  isSafeCommitRejectionEntry,
  sanitizeDiagnostics,
  formatRedactedBugReport,
  formatSingleRequestBugReport,
  requestMetadata,
  filteredRequests,
  requestsTable,
  requestsPage,
  exportRequests,
  inspectRequest,
};
