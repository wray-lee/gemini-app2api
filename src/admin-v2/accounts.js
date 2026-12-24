'use strict';

import { L, t } from './i18n.js';
import {
  $,
  DEMO,
  S,
  OAuth,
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
  formatResetCountdown,
  formatBytes,
  empty,
  definition,
  select,
  fold,
  telemetryErrorChips,
  accountDisplayName,
  accountCoolingDown,
  accountAuthBroken,
  accountNeedsSignIn,
  accountAtCapacity,
  accountRoutingEligible,
  accountRoutingLabel,
  accountStatus,
  quotaRefreshBlockReason,
  routeHash,
  toast,
  captureFocus,
  ensureVisibleInDrawer,
  restoreFocus,
  restoreDisplacedAccountFocus,
  setBackgroundInert,
  safeError,
  api,
  openDialog,
  confirmDialog,
  labelDialog,
  mutationDone,
  hooks,
} from './state.js';
import {
  clearPrivacyState,
  accountConversationsDangerView,
  accountPrivacyView,
  memoryPanel,
  historyPulse,
  accountStatusStrip,
  scanAccountStatus,
  SUBSCRIPTION_GROUP_ORDER,
  accountSubscriptionKey,
  subscriptionGroupLabel,
  subscriptionLabel,
  accountSubscriptionView,
} from './account-privacy.js';

const quotaPending = new Set();
const accountDisclosures = new Set(), quotaRefreshErrors = new Map(), collapsedPlanGroups = new Set();
const modelTests = new Map();

function clearAccountState() {
  modelTests.clear();
  quotaRefreshErrors.clear();
  accountDisclosures.clear();
  collapsedPlanGroups.clear();
  clearPrivacyState();
}

function autoRefreshControl() {
  return el('label', { class: 'check-label auto-refresh', for: 'auto-refresh' }, el('input', { id: 'auto-refresh', type: 'checkbox', role: 'switch', checked: S.auto, onChange: event => { S.auto = event.target.checked; savePref('gemini_quota_auto', String(S.auto)); if (S.auto) S.nextAuto = 0; hooks.scheduleRefresh(); hooks.maybeAutoRefresh(); } }), L('Auto refresh every 5 min', '每 5 分鐘自動更新', '每 5 分钟自动刷新'));
}

function bulkStatusText() {
  const j = S.bulkJob;
  if (S.bulkError) return L('Update failed. Showing previous values. Try again.', '更新失敗，顯示上次數字，請重試。');
  if (S.bulkBusy && j?.status !== 'running') return L('Starting usage check… Saved values stay visible.', '正在開始用量查詢… 會繼續顯示已儲存數值。');
  if (!j) return L('Checks do not call a model', '查詢狀態不會消耗模型配額', '查询状态不消耗模型配额');
  const counts = L(`${j.updated} updated · ${j.missing} missing · ${j.failed} failed · ${j.skipped} skipped`, `${j.updated} 已更新 · ${j.missing} 未提供 · ${j.failed} 失敗 · ${j.skipped} 已略過`);
  return `${DEMO ? L('Simulated · ', '模擬 · ') : ''}${j.completed}/${j.total} · ${counts}${j.status === 'running' ? L(' · refreshing…', ' · 更新中…') : j.status === 'cancelled' ? L(' · cancelled', ' · 已取消') : L(' · finished', ' · 完成')}${j.failed ? L(' — failed accounts show previous values.', ' — 更新失敗的帳戶會顯示上次數值。') : ''}`;
}
function updateBulkUI() {
  const status = $('bulk-status'); if (status) { status.textContent = bulkStatusText(); status.dataset.state = S.bulkError || S.bulkJob?.failed ? 'error' : S.bulkBusy ? 'running' : 'idle'; }
  const button = $('refresh-all'); if (button) button.disabled = S.bulkBusy || S.loading;
}
function applyBulkJob(job) {
  if (!job || !Array.isArray(job.results) || !['running', 'completed', 'cancelled'].includes(job.status)) throw { code: 'INVALID_RESPONSE' };
  S.bulkJob = job;
  let terminalCount = 0;
  for (const result of job.results) {
    if ((['updated', 'missing'].includes(result.status) || result.status === 'skipped' && result.reason === 'QUOTA_SNAPSHOT_NEWER') && result.quota) {
      for (const list of [S.accounts, S.overview?.accounts]) { const account = list?.find(a => a.id === result.accountId); if (account) account.quota = result.quota; }
      quotaRefreshErrors.delete(result.accountId);
    } else if (result.status === 'failed') {
      const code = typeof result.reason === 'string' && /^[A-Z0-9_]{1,64}$/.test(result.reason) ? result.reason : '';
      quotaRefreshErrors.set(result.accountId, {
        code,
        message: code ? safeError({ code }) : L('Could not get newer data.', '未能取得較新資料。'),
      });
    }
    if (['updated', 'missing', 'failed', 'skipped'].includes(result.status)) terminalCount++;
  }
  const saved = captureFocus();
  if (S.route === 'overview' && terminalCount > 0) {
    hooks.updateContent();
  } else {
    if (terminalCount > 0) {
      reconcileAccountList({ updateQuotas: true, jobResults: job.results });
    }
    for (const result of job.results) {
      if (!['queued', 'running', 'updated', 'missing', 'failed', 'skipped'].includes(result.status)) continue;
      const account = S.accounts?.find(a => a.id === result.accountId);
      if (!account) continue;
      for (const detailed of document.querySelectorAll(`.account-quota[data-quota="${CSS.escape(result.accountId)}"]`)) {
        detailed.replaceWith(accountQuotaView(account));
      }
      const rawPaths = $(`drawer-raw-paths-${result.accountId}`);
      if (rawPaths) {
        const rawPathsNode = accountRawRowIdentities(account);
        rawPaths.replaceChildren(...(rawPathsNode ? [rawPathsNode] : []));
      }
    }
    if (terminalCount > 0) {
      const filters = $('account-quick-filters');
      if (filters) filters.replaceWith(quickFilterPills());
      const pulse = $('pool-pulse');
      if (pulse) pulse.replaceWith(poolPulseGrid());
    }
    if (!$('action-dialog')?.open) {
      if (saved && (!document.activeElement || document.activeElement === document.body || !document.activeElement.isConnected)) {
        restoreFocus(saved);
        restoreDisplacedAccountFocus(saved);
      }
      if (S.selectedAccountId && !$('account-drawer')?.hidden && (!document.activeElement || document.activeElement === document.body || !$('account-drawer')?.contains(document.activeElement))) {
        $('account-drawer')?.focus({ preventScroll: true });
      }
    }
  }
  updateBulkUI();
}
async function requestBulkJob(trigger, epoch) {
  if (S.bulkJob?.status === 'running') {
    try { return await api(`/accounts/quota-refresh/${encodeURIComponent(S.bulkJob.id)}`); }
    catch (error) { if (epoch !== S.epoch || !S.authenticated || error.code !== 'QUOTA_REFRESH_JOB_NOT_FOUND') throw error; S.bulkJob = null; }
  }
  if (epoch !== S.epoch || !S.authenticated || document.hidden) throw { code: 'REQUEST_CANCELLED' };
  return api('/accounts/quota-refresh', { method: 'POST', data: { trigger } });
}
async function startBulkRefresh(trigger = 'manual') {
  if (!S.authenticated || S.bulkBusy || document.hidden) return;
  S.bulkBusy = true; S.bulkError = ''; S.nextAuto = Date.now() + 300000; updateBulkUI();
  if (S.route === 'accounts') void scanAccountStatus(trigger);
  const epoch = S.epoch;
  try {
    const result = await requestBulkJob(trigger, epoch);
    if (epoch !== S.epoch || !S.authenticated) return;
    applyBulkJob(result.job);
    if (result.job.status === 'running') { scheduleBulkPoll(epoch); return; }
  } catch (error) { if (epoch === S.epoch && S.authenticated) S.bulkError = safeError(error); }
  if (epoch === S.epoch) { S.bulkBusy = false; updateBulkUI(); }
}
function scheduleBulkPoll(epoch) {
  clearTimeout(S.bulkPoll);
  S.bulkPoll = setTimeout(async () => {
    if (epoch !== S.epoch || !S.authenticated) return;
    if (document.hidden) { scheduleBulkPoll(epoch); return; }
    try {
      const { job } = await api(`/accounts/quota-refresh/${encodeURIComponent(S.bulkJob.id)}`);
      if (epoch !== S.epoch || !S.authenticated) return;
      applyBulkJob(job);
      if (job.status === 'running') { scheduleBulkPoll(epoch); return; }
    } catch (error) {
      if (epoch !== S.epoch) return;
      if (error.code === 'QUOTA_REFRESH_JOB_NOT_FOUND') {
        S.bulkJob = null; S.bulkBusy = false; S.bulkError = ''; S.nextAuto = 0;
        await hooks.refresh(); return;
      }
      S.bulkError = safeError(error);
    }
    S.bulkBusy = false; updateBulkUI();
  }, 700);
}

const quotaPercentLabel = (q, row) => q.source === 'official' && q.provider === 'google-robin' && row.percentMeaning === 'used' ? L('Used', '已用') : L('Provider percentage (meaning unspecified)', '供應商百分比（未指明含義）');
const isUsageWindowRefresh = (q, row) => q.source === 'official' && q.provider === 'google-robin' && row.timestampMeaning === 'window_refresh';
const quotaTimestampLabel = (q, row) => isUsageWindowRefresh(q, row) ? L('Usage window refreshes: ', '用量視窗更新時間：') : L('Google quota time: ', 'Google 配額時間：');
const isQuotaRefreshError = id => quotaRefreshErrors.has(id) && quotaRefreshErrors.get(id)?.code !== 'QUOTA_REFRESH_THROTTLED';
function orderedQuotaRows(rows) {
  if (!Array.isArray(rows) || rows.length <= 1) return Array.isArray(rows) ? [...rows] : [];
  const rank = row => { const id = quotaRowIdentity(row); return id === 'current' ? 0 : id === 'weekly' ? 1 : 2; };
  return rows.map((row, index) => ({ row, index, rank: rank(row) })).sort((a, b) => (a.rank - b.rank) || (a.index - b.index)).map(entry => entry.row);
}
function quotaView(account, detailed = false) {
  if (detailed) return accountQuotaView(account);
  const q = account.quota || {}, rows = orderedQuotaRows(q.usageRows).slice(0, 2), budgets = (q.budgets || []).slice(0, 1), known = q.source === 'official';
  const failed = q.status === 'error' || isQuotaRefreshError(account.id);
  return el('div', { class: 'overview-quota', 'data-quota': account.id },
    el('div', { class: 'overview-quota-head' }, el('strong', {}, L('Usage', '用量')), failed && el('span', { class: 'help' }, L('Update failed', '更新失敗'))),
    el('p', { class: 'help' }, known ? L('Raw provider values; not inferred remaining balances.', '供應商原始數值，不會推算為剩餘額度。') : L('No provider quota snapshot. Local counts remain separate.', '未有供應商配額快照。本地計數會分開顯示。')),
    rows.map(row => {
      const cd = isUsageWindowRefresh(q, row) && row.providerTimestamp ? formatResetCountdown(row.providerTimestamp) : '';
      return el('div', { class: 'overview-quota-row' }, el('span', {}, row.label), el('strong', { class: 'number' }, `${quotaPercentLabel(q, row)}: ` + (finite(row.providerPercent) ? `${num(row.providerPercent)}%` : L('Not supplied', '未提供'))), finite(row.providerPercent) && el('div', { class: 'mini-bar', 'aria-hidden': 'true' }, el('span', { style: `width:${Math.max(0, Math.min(100, row.providerPercent))}%` })), el('small', { class: 'quota-time' }, quotaTimestampLabel(q, row), row.providerTimestamp ? [cd && `${cd} (`, el('time', { datetime: row.providerTimestamp, title: row.providerTimestamp }, date(row.providerTimestamp)), cd && ')'] : '—'));
    }),
    budgets.map((budget, index) => el('div', { class: 'overview-quota-row' }, el('span', {}, L(`Budget ${index + 1} · scope not supplied`, `額度 ${index + 1} · 未提供適用範圍`)), el('strong', { class: 'number' }, finite(budget.available) || finite(budget.max) ? `${finite(budget.available) ? num(budget.available) : '—'} / ${finite(budget.max) ? num(budget.max) : '—'}` : L('Not supplied', '未提供')), finite(budget.remainingPercent) && el('small', {}, L('Remaining: ', '剩餘：') + `${num(budget.remainingPercent)}%`))),
    known && !rows.length && !budgets.length && el('p', { class: 'help' }, L('Quota not supplied', '未提供額度')),
    el('small', { class: 'quota-time' }, q.updatedAt ? L('Observed ', '觀察時間 ') + date(q.updatedAt) : L('Observation time not supplied', '未提供觀察時間')),
    failed && el('small', { class: 'help' }, L('Showing previous values. Refresh on the account page.', '顯示上次數字，可到帳戶頁更新。')));
}
// Account-page contract: provider values lead; local activity and technical evidence stay separate.
function accountDisclosure(kind, id, title, content) {
  const key = `${kind}-${id}`;
  const existing = document.querySelector(`[data-${kind}-details="${CSS.escape(id)}"]`);
  const open = existing ? existing.open : accountDisclosures.has(key);
  if (open) accountDisclosures.add(key); else accountDisclosures.delete(key);
  return el('details', { class: 'account-disclosure', [`data-${kind}-details`]: id, open, onToggle: event => {
    if (!event.currentTarget.isConnected) return;
    if (event.currentTarget.open) accountDisclosures.add(key); else accountDisclosures.delete(key);
  } }, el('summary', { id: `account-disclosure-${key}`, onClick: event => {
    // Native toggle events are deferred; record the imminent state before a quick refresh.
    if (event.currentTarget.parentElement.open) accountDisclosures.delete(key); else accountDisclosures.add(key);
  } }, title), content);
}
function bulkResultView(a) {
  const result = S.bulkJob?.results?.find(r => r.accountId === a.id);
  if (!result) return null;
  const status = { queued: L('Waiting', '等候中'), running: L('Checking', '查詢中'), updated: L('Usage updated', '用量已更新'), missing: L('No new usage values supplied', '未提供新用量數值'), failed: L('Lookup failed; saved values kept where available', '查詢失敗；如有已儲存數值會保留'), skipped: L('Skipped', '已略過') }[result.status] || t('unknown');
  const reason = { ACCOUNT_DISABLED: L('account disabled', '帳戶已停用'), ACCOUNT_LOGIN_REQUIRED: L('sign-in needed', '需要登入'), ACCOUNT_BUSY: L('account busy', '帳戶忙碌中'), QUOTA_REFRESH_THROTTLED: L('checked less than 30 seconds ago', '30 秒內已查詢'), QUOTA_SNAPSHOT_NEWER: L('newer saved usage kept', '保留較新用量'), QUOTA_AUTH_REJECTED: L('quota lookup rejected (Workspace / managed accounts may not expose quota)', '配額查詢被拒（Workspace／受管帳戶可能不支援）', '配额查询被拒（Workspace／托管账号可能不支持）') }[result.reason];
  return el('p', { class: 'help', 'data-bulk-account-result': a.id }, L('Last Refresh all: ', '上次全部更新：'), status, reason ? ` · ${reason}` : '', result.reason && !reason && /^[A-Z0-9_]{1,64}$/.test(result.reason) ? ` · ${result.reason}` : '');
}
function accountRawRowIdentities(a) {
  const rows = orderedQuotaRows(a.quota?.usageRows);
  return rows.some(r => r.sourcePath)
    ? fold(`quota-paths-${a.id}`, L('Raw row identities', '原始資料列識別'), definition(rows.map(r => [r.label || t('unknown'), mono(r.sourcePath || L('Not supplied', '未提供'))])))
    : null;
}
function accountQuotaView(a) {
  const q = a.quota || {}, known = q.source === 'official', pending = quotaPending.has(a.id);
  const rows = orderedQuotaRows(q.usageRows).slice(0, 32), budgets = (q.budgets || []).slice(0, 32), refills = (q.refills || []).slice(0, 32);
  const stamp = (label, value, attrs = {}, { countdown = false } = {}) => {
    const cd = countdown && value ? formatResetCountdown(value) : '';
    return el('span', { class: 'quota-time', ...attrs }, label, value ? [cd && `${cd} (`, el('time', { datetime: value, title: value }, date(value)), cd && ')'] : '—');
  };
  const blocked = quotaRefreshBlockReason(a), hasData = rows.length > 0 || budgets.length > 0 || refills.length > 0;
  const quotaErr = quotaRefreshErrors.get(a.id);
  const throttled = quotaErr?.code === 'QUOTA_REFRESH_THROTTLED';
  const failed = q.status === 'error' || (Boolean(quotaErr) && !throttled);
  const effectiveQuotaErrorCode = quotaErr?.code || q.errorCode || '';
  const quotaLookupRejectedWithoutData = failed && !hasData && effectiveQuotaErrorCode === 'QUOTA_AUTH_REJECTED' && a.status === 'ready' && a.subscription?.status === 'ok';
  const observedAt = r => r.observedAt || r.updatedAt || q.usageUpdatedAt || q.updatedAt;
  const commonObservation = rows.length > 0 && rows.every(r => observedAt(r) === observedAt(rows[0]));
  const feedback = pending
    ? L('Updating usage…', '正在更新用量…')
    : throttled ? quotaErr.message
    : quotaLookupRejectedWithoutData
      ? L('Google rejected the quota lookup (GetUsageInfo). Google Workspace or managed accounts may not expose consumer quota windows, so chat may still work; if sign-in expired or chat also fails, reconnect this account. (QUOTA_AUTH_REJECTED)', 'Google 拒絕了配額查詢（GetUsageInfo）。Google Workspace 或受管帳戶可能不支援消費版配額視窗，對話仍可能正常；若登入已過期或對話亦失敗，請重新連接此帳戶。（QUOTA_AUTH_REJECTED）', 'Google 拒绝了配额查询（GetUsageInfo）。Google Workspace 或托管账号可能不支持消费版配额窗口，对话仍可能正常；若登录已过期或对话也失败，请重新连接此账号。（QUOTA_AUTH_REJECTED）')
    : failed ? L('Update failed. ', '更新失敗。') + (hasData ? L('Showing previous values. ', '顯示上次數字。') : L('No usage data yet. ', '尚未取得用量。')) + (quotaErr?.message || q.errorCode || 'QUOTA_ERROR')
    : q.status === 'missing' ? hasData ? L('No new values returned. Showing previous values.', '未取得新數字，顯示上次數字。') : L('No usage data returned.', '未取得用量資料。')
    : hasData ? '' : L('No usage data yet.', '尚未取得用量。');
  return el('section', { class: 'account-quota', 'data-quota': a.id, 'aria-label': L('Provider usage', '供應商用量') },
    bulkResultView(a),
    el('div', { class: 'account-section-head' }, el('h3', {}, L('Usage', '用量'))),
    rows.length > 0 && el('p', { class: 'quota-value-note', 'data-quota-value-note': '' }, L('Google raw percentages — not a remaining balance or a local request count.', 'Google 原始百分比 — 不等於剩餘額度或本地請求數。')),
    el('div', { class: 'quota-tiles', 'aria-busy': String(pending) }, rows.map(r => el('div', { class: 'quota-tile', 'data-quota-usage': '' },
      el('h4', {}, r.label), el('span', { class: 'quota-time', 'data-quota-percent-meaning': '' }, quotaPercentLabel(q, r)), el('strong', { class: 'quota-value number', 'data-quota-percent': '' }, finite(r.providerPercent) ? `${num(r.providerPercent)}%` : L('Not supplied', '未提供')),
      finite(r.providerPercent) && el('div', { class: 'quota-bar', 'aria-hidden': true }, el('span', { style: `width:${Math.max(0, Math.min(100, r.providerPercent))}%` })),
      stamp(quotaTimestampLabel(q, r), r.providerTimestamp, { 'data-quota-provider-time': '' }, { countdown: isUsageWindowRefresh(q, r) }),
      !commonObservation && stamp(L('Display observed: ', '顯示值觀察時間：'), observedAt(r), { 'data-quota-observed': '' }))),
    budgets.map((b, i) => el('div', { class: 'quota-tile quota-budget', 'data-quota-budget': '' },
      el('h4', {}, L(`Budget ${i + 1} · scope not supplied`, `額度 ${i + 1} · 未提供適用範圍`)),
      (finite(b.available) || finite(b.max)) && el('div', {}, el('span', { class: 'quota-time' }, L('Available / maximum', '可用／上限')), el('strong', { class: 'quota-value number' }, `${finite(b.available) ? num(b.available) : '—'} / ${finite(b.max) ? num(b.max) : '—'}`)),
      finite(b.remainingPercent) && el('span', {}, L('Remaining: ', '剩餘：') + `${num(b.remainingPercent)}%`),
      finite(b.providerPercent) && el('span', {}, L('Provider percentage (meaning unspecified): ', '供應商百分比（未指明含義）：') + `${num(b.providerPercent)}%`),
      b.unit != null && el('span', { class: 'quota-time' }, L('Provider unit code: ', '供應商單位代碼：') + b.unit),
      b.refillAt && stamp(L('Next refill: ', '下次補充：'), b.refillAt, {}, { countdown: true }), stamp(L('Budget observed: ', '額度觀察時間：'), q.budgetsUpdatedAt || q.budgetUpdatedAt || q.updatedAt))),
    !rows.length && !budgets.length && el('div', { class: 'quota-unavailable' }, el('strong', {}, L('Quota not supplied', '未提供額度')), el('p', {}, known ? L('Google returned no usage values.', 'Google 沒有回傳用量數值。') : L('No provider quota snapshot. Local activity is shown separately.', '尚無供應商配額資料。本地活動會分開顯示。')), !refills.length && el('span', { class: 'quota-time' }, L('Refill / reset time not supplied', '未提供補充／重置時間')))),
    el('div', { class: 'quota-feedback', 'data-quota-feedback': '', 'data-state': pending ? 'pending' : failed ? 'error' : 'snapshot', id: `quota-feedback-${a.id}`, tabindex: '-1', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' },
      el('p', {}, feedback), commonObservation && stamp(L('Display observed: ', '顯示值觀察時間：'), observedAt(rows[0]), { 'data-quota-observed': '' })),
    el('div', { class: 'quota-controls' }, btn([icon('refresh'), pending ? L('Refreshing…', '更新中…') : L('Refresh quota', '更新額度')], () => refreshAccountQuota(a), { 'data-action': 'refresh-quota', 'data-id': a.id, disabled: pending || Boolean(blocked), 'aria-label': L('Refresh quota for ', '更新額度：') + accountDisplayName(a) }), el('span', { class: 'help', 'data-quota-block-reason': '' }, blocked || L('Read-only · this account only', '唯讀 · 只限此帳戶'))),
    accountDisclosure('quota', a.id, L('Source, timing & limit details', '來源、時間與用量說明'), el('div', { class: 'disclosure-body' },
      el('p', {}, L('Verified GetUsageInfo rows show used percentages and usage-window refresh times. A window refresh is not a guarantee that all quota refills to maximum. Unidentified rows keep unspecified meanings. Next refill is not necessarily a full reset. No remaining balance is inferred.', '已核實的 GetUsageInfo 資料列會顯示已用百分比及用量視窗更新時間。視窗更新不保證所有配額補滿；來源未核實的資料列仍保留未指明含義。下次補充也不一定等於完整重置，亦不會推算剩餘額度。')),
      el('p', {}, L('Missing values stay unknown. Refresh only queries this account; no model response is generated.', '未提供的數值會保持未知。更新只查詢此帳戶，不會生成模型回應。')),
      stamp(L('Last attempt: ', '上次查詢：'), q.lastAttemptAt), el('span', { class: 'quota-time' }, L('Source: ', '來源：') + (q.source || 'unknown')),
      !refills.length && !budgets.some(b => b.refillAt) && !rows.some(r => r.providerTimestamp) && el('p', {}, L('Refill / reset time not supplied', '未提供補充／重置時間')),
      refills.map(r => el('div', {}, stamp(L('Next refill: ', '下次補充：'), r.refillAt, {}, { countdown: true }), (r.action != null || r.featureMode != null) && mono(`action ${r.action ?? '—'} · feature ${r.featureMode ?? '—'}`))),
      rows.filter(r => r.helpItems?.length).map(r => el('div', {}, el('strong', {}, r.helpTitle || r.label), r.helpItems.map(h => el('p', {}, el('strong', {}, h.label + ': '), h.description)))))));
}
async function refreshAccountQuota(account) {
  if (quotaPending.has(account.id)) return;
  if (DEMO) { toast(L('Synthetic preview only. No Google request sent.', '僅為合成預覽，沒有發送 Google 請求。')); return; }
  const epoch = S.epoch, returnFocus = document.activeElement?.dataset.action === 'refresh-quota', inDrawer = Boolean($('account-drawer')?.contains(document.activeElement));
  quotaRefreshErrors.delete(account.id); quotaPending.add(account.id); hooks.render();
  try { await api(`/accounts/${encodeURIComponent(account.id)}/quota`, { method: 'POST', data: {} }); if (S.epoch === epoch) await hooks.refresh(); }
  catch (error) { if (S.epoch === epoch && S.authenticated) { quotaRefreshErrors.set(account.id, { code: error?.code || '', message: safeError(error) }); await hooks.refresh(); } }
  finally {
    quotaPending.delete(account.id); hooks.render();
    if (returnFocus && S.epoch === epoch && S.authenticated && S.route === 'accounts' && !$('action-dialog')?.open && (!document.activeElement || document.activeElement === document.body || (inDrawer && document.activeElement === $('account-drawer')) || document.activeElement?.dataset.action === 'refresh-quota')) {
      const drawer = $('account-drawer');
      const target = [...document.querySelectorAll(`[data-action="refresh-quota"][data-id="${CSS.escape(account.id)}"]`)].find(n => inDrawer ? Boolean(drawer?.contains(n)) : !drawer?.contains(n));
      if (target && !target.disabled) { target.focus({ preventScroll: true }); if (inDrawer) ensureVisibleInDrawer(target); }
    }
  }
}

function accountModelTelemetryView(a) {
  const models = S.overview?.models || Object.keys(a.modelTelemetry || {}) || ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto'];
  const matrix = a.modelTelemetry || {};
  return el('section', { class: 'drawer-section drawer-model-telemetry', 'data-account-model-telemetry': a.id },
    el('h3', { class: 'drawer-section-title' },
      el('span', {}, L('Per-Model Traffic & Errors', '各模型流量與錯誤分佈')),
      el('span', { class: 'telemetry-privacy-tag' }, L('Zero prompt logging', '零提示詞日誌'))),
    el('div', { class: 'drawer-telemetry-list' }, models.map(model => {
      const s = matrix[model] || {};
      return el('article', { class: 'drawer-telemetry-item', 'data-account-telemetry-model': model },
        el('div', { class: 'drawer-telemetry-head' },
          el('div', { class: 'telemetry-model-title' },
            mono(model),
            (s.inFlight ?? 0) > 0 && badge(L(`${num(s.inFlight)} active`, `${num(s.inFlight)} 執行中`), 'amber')),
          el('span', { class: 'telemetry-last-used' },
            s.lastUsedAt ? relativeTime(s.lastUsedAt) : L('Not used yet', '尚未呼叫'))),
        el('div', { class: 'drawer-telemetry-metrics number' },
          el('span', {}, L(`${num(s.requests ?? 0)} reqs`, `${num(s.requests ?? 0)} 請求`)),
          el('span', { class: 'mono' }, formatBytes(s.outputBytes ?? 0)),
          el('span', {}, L(`${num(s.retries ?? 0)} retries`, `${num(s.retries ?? 0)} 重試`)),
          el('span', {}, L(`${num(s.softErrors ?? 0)} soft`, `${num(s.softErrors ?? 0)} 軟錯誤`)),
          el('span', {}, L(`${num(s.failures ?? 0)} fail`, `${num(s.failures ?? 0)} 失敗`))),
        telemetryErrorChips(s));
    })));
}

function upstreamErrorView(evidence, status) {
  if (!evidence || (evidence.upstreamHttpStatus == null && evidence.grpcStatus == null && evidence.http2ResetCode == null && evidence.http2GoawayCode == null && !evidence.upstreamMessage)) return null;
  const http2SessionGoaway = Number.isSafeInteger(evidence.http2GoawayCode);
  return el('div', { class: 'form-stack', 'data-upstream-error': '' },
    el('div', { class: 'row' }, mono(`Gateway HTTP ${status ?? '—'} · Google HTTP ${evidence.upstreamHttpStatus ?? '—'} · gRPC ${evidence.grpcStatus ?? '—'}`)),
    (Number.isSafeInteger(evidence.http2ResetCode) || http2SessionGoaway) && el('div', { class: 'row', 'data-http2-reset': '' }, mono(http2SessionGoaway ? `HTTP/2 GOAWAY ${evidence.http2GoawayCode}` : `HTTP/2 RST_STREAM ${evidence.http2ResetCode}`), el('span', { class: 'help' }, http2SessionGoaway ? L('Session-level GOAWAY, not a stream reset or gRPC status.', '連線層級 GOAWAY，並非串流重設或 gRPC 狀態。') : L('Transport reset code, not gRPC status.', '傳輸重設碼，並非 gRPC 狀態。'))),
    definition([[L('Native completion flag (not task completion)', '原生完成標記（並非任務完成）'), typeof evidence.modelCompleted === 'boolean' ? String(evidence.modelCompleted) : L('Not supplied', '未提供')], [L('Resolved native mode', '實際原生模式'), evidence.observedMode ?? L('Not supplied', '未提供')], [L('Resolved thinking level', '實際 Thinking level'), evidence.observedThinking ?? L('Not supplied', '未提供')], ...(Number.isSafeInteger(evidence.nativeCompletenessState) ? [[L('Model field19 (raw enum)', '模型欄位19（原始 enum）'), evidence.nativeCompletenessState]] : []), ...(Number.isSafeInteger(evidence.pingSentCount) ? [[L('Keepalive PING sent', '已發送 keepalive PING'), `${evidence.pingSentCount} · ${L('last DATA', '最後 DATA')} ${Math.round((evidence.lastApplicationDataAgoMs ?? 0) / 1000)}s ${L('ago', '前')} · ${Math.round((evidence.transportElapsedMs ?? 0) / 1000)}s ${L('elapsed', '已用')}`]] : []), ...(['session', 'stream', 'connection'].includes(evidence.http2FailureScope) ? [[L('HTTP/2 failure scope', 'HTTP/2 失敗範圍'), evidence.http2FailureScope + (evidence.http2GoawayReason ? ' · ' + evidence.http2GoawayReason : '')]] : [])]),
    evidence.outputFailureSource === 'exact_text_signature' && notice(L('Gateway output check: known whole-answer error text. This is a gateway text-signature rule, not a Google error status.', '閘道輸出檢查：已知整段錯誤正文。此為閘道文字簽名規則，並非 Google 錯誤狀態。'), 'amber', { 'data-output-failure-source': evidence.outputFailureSource }),
    (Number(status) >= 400 || evidence.upstreamMessage) && el('strong', {}, L('Google error message (original)', 'Google 錯誤原文')),
    (Number(status) >= 400 || evidence.upstreamMessage) ? el('pre', { tabindex: '0', 'data-upstream-message': '', style: 'white-space:pre-wrap;overflow-wrap:anywhere;max-width:40rem' }, evidence.upstreamMessage || L('Google did not return an error message.', 'Google 未回傳錯誤文字。')) : el('p', { class: 'help', 'data-native-verification': '' }, L('Native protocol verification recorded. This does not certify that the requested task was completed.', '已記錄原生協議驗證，並不證明請求的任務已完成。')));
}

async function testAccountModel(a, model) {
  const key = `${a.id}:${model}`;
  if (modelTests.get(key)?.status === 'busy') return;
  const epoch = S.epoch;
  const active = document.activeElement;
  const returnFocus = active?.dataset?.action === 'test-model' && active?.dataset?.id === a.id && active?.dataset?.model === model;
  const inDrawer = Boolean($('account-drawer')?.contains(active));
  modelTests.set(key, { status: 'busy' }); hooks.updateContent();
  try {
    if (a.routingAllowed === false) throw { code: 'ACCOUNT_ROUTING_EXCLUDED' };
    const result = DEMO ? { model, choices: [{ message: { content: 'Synthetic OK' } }] } : await api(`/accounts/${encodeURIComponent(a.id)}/test`, { method: 'POST', data: { model } });
    if (result.model !== model || typeof result.choices?.[0]?.message?.content !== 'string' || !result.choices[0].message.content.trim()) throw { code: 'INVALID_RESPONSE' };
    if (epoch !== S.epoch || !S.authenticated) return;
    modelTests.set(key, { status: 'ok', at: Date.now() });
  } catch (error) { if (epoch !== S.epoch || !S.authenticated) return; modelTests.set(key, { status: 'fail', at: Date.now(), error: /^[A-Z0-9_]{1,64}$/.test(error?.code || '') ? error.code : 'REQUEST_FAILED' }); }
  hooks.updateContent();
  if (returnFocus && epoch === S.epoch && S.authenticated && S.route === 'accounts' && !$('action-dialog')?.open && (!document.activeElement || document.activeElement === document.body || (inDrawer && document.activeElement === $('account-drawer')) || (document.activeElement?.dataset?.action === 'test-model' && document.activeElement?.dataset?.id === a.id && document.activeElement?.dataset?.model === model))) {
    const drawer = $('account-drawer');
    const target = [...document.querySelectorAll(`[data-action="test-model"][data-id="${CSS.escape(a.id)}"][data-model="${CSS.escape(model)}"]`)].find(n => inDrawer ? Boolean(drawer?.contains(n)) : !drawer?.contains(n));
    if (target && !target.disabled) { target.focus({ preventScroll: true }); if (inDrawer) ensureVisibleInDrawer(target); }
  }
}

const modelExcludedByPlan = (a, model) =>
  Array.isArray(a.planExcludedModels) && a.planExcludedModels.includes(model);
const planExcludedLabel = (a, model) =>
  model === 'gemini-carbon' && a.subscription?.promo === 'jio'
    ? L('Jio · not routed', 'Jio · 不使用此帳戶', 'Jio · 不使用此账户')
    : model === 'gemini-helium' && a.subscription?.tier === 'free'
      ? L('Free plan · not routed (use auto)', 'Free 方案 · 不路由（改用 auto）', 'Free 方案 · 不路由（改用 auto）')
      : L('Requires Pro / Ultra · not routed', '需 Pro / Ultra 方案 · 不路由', '需 Pro / Ultra 方案 · 不路由');
function modelStateLabel(state) {
  return ({ unverified: L('Not verified', '未驗證'), verified: L('Last verified', '曾成功驗證'), rejected: L('Previous upstream rejection', '曾被上游拒絕'), blocked: L('Previous account rejection (historical)', '過往帳戶拒絕紀錄') })[state] || L('Not verified', '未驗證');
}
function accountModelStates(a) {
  const entries = Object.entries(a.modelStates || {});
  const models = entries.length ? entries : (S.overview?.models || []).map(m => [m, { state: 'unverified' }]);
  return el('div', { class: 'compact-models', 'data-account-model-states': a.id }, models.map(([model, state]) => {
    const currentState = state?.state || 'unverified';
    const planExcluded = modelExcludedByPlan(a, model);
    const result = modelTests.get(`${a.id}:${model}`), blocked = a.routingAllowed === false || a.authenticationStatus !== 'signed_in';
    return el('div', { class: 'compact-model-row', 'data-provider-model': model, 'data-provider-state': currentState, ...(planExcluded ? { 'data-plan-excluded': 'true' } : {}) },
      mono(model),
      el('div', { class: 'model-row-controls' },
        badge(planExcluded ? planExcludedLabel(a, model) : modelStateLabel(currentState), planExcluded ? '' : currentState === 'verified' ? 'teal' : ['rejected', 'blocked'].includes(currentState) ? 'rose' : ''),
        el('span', { role: 'status', class: `model-test-result ${result?.status || ''}`, title: result?.error || (result?.at ? date(result.at) : ''), 'data-model-test-result': '' }, result?.status === 'busy' ? '…' : result?.status === 'ok' ? 'OK' : result?.status === 'fail' ? 'Fail' : '—'),
        btn('Test', () => testAccountModel(a, model), { class: 'compact', 'data-action': 'test-model', 'data-id': a.id, 'data-model': model, disabled: blocked || result?.status === 'busy', title: blocked ? L('Account unavailable or excluded by routing policy', '帳戶未登入或被路由政策排除') : L('Test this account and model', '測試此帳戶及模型') })),
      result?.status === 'fail' && el('small', { class: 'model-test-error' }, result.error),
      Boolean(state?.checkedAt) && el('span', { class: 'help', 'data-model-checked-at': '' }, (currentState === 'verified' ? L('Last verified: ', '上次成功驗證：') : currentState === 'rejected' ? L('Last rejected: ', '上次拒絕：') : L('Last checked: ', '上次檢查：')) + date(state.checkedAt)));
  }));
}

function accountAttentionReasons(a) {
  const reasons = [];
  if (a.status === 'auth_error' || a.authenticationStatus === 'auth_error') reasons.push({ key: 'auth', label: L('Authentication error', '驗證失敗'), tone: 'rose' });
  else if (a.status === 'login_required' || a.authenticationStatus === 'login_required') reasons.push({ key: 'auth', label: L('Sign-in required', '需要重新登入'), tone: 'amber' });
  if (accountCoolingDown(a)) reasons.push({ key: 'cooldown', label: L('Routing cooldown', '路由冷卻中'), tone: 'amber' });
  const hasQuotaError = a.quota?.status === 'error' || isQuotaRefreshError(a.id);
  if (hasQuotaError) reasons.push({ key: 'quota', label: L('Quota refresh failed', '額度更新失敗'), tone: 'amber' });
  const rejected = Object.values(a.modelStates || {}).filter(s => ['rejected', 'blocked'].includes(s.state)).length;
  if (rejected) reasons.push({ key: 'models', label: L(`${rejected} previous upstream rejection${rejected === 1 ? '' : 's'}`, `${rejected} 個過往上游拒絕紀錄`), tone: 'rose' });
  return reasons.map(reason => ({ ...reason, category: reason.key === 'quota' ? 'freshness' : reason.key === 'cooldown' ? 'pause' : 'action' }));
}
const accountHasAttention = a => accountAttentionReasons(a).length > 0;
function accountCategoryLabel(category) {
  return ({ action: L('Action needed', '需要行動'), pause: L('Routing paused', '路由暫停'), freshness: L('Data freshness', '資料新鮮度') })[category] || category;
}
function clearAccountCategory() {
  S.accountCategory = ''; S.accountAttention = false; S.accountQuickFilter = '';
  hooks.updateContent();
  $('account-search')?.focus({ preventScroll: true });
}
function accountSearchText(a) {
  const tier = accountSubscriptionKey(a), promo = tier !== 'unknown' ? (a.subscription?.promo || '') : '';
  const tierWords = tier === 'free' ? 'free 免費 免费' : tier === 'unknown' ? 'unknown 未知' : tier;
  const promoWords = promo === 'student' ? 'student 學生 学生' : promo;
  return `${a.id} ${a.label || ''} ${tierWords} ${promoWords}`.toLowerCase();
}
function filteredAccounts(all = S.accounts || []) {
  const q = S.accountQuery.trim().toLowerCase();
  return all.filter(a => (!q || accountSearchText(a).includes(q)) && (!S.accountPlan || accountSubscriptionKey(a) === S.accountPlan) && (!S.accountStatus || (S.accountStatus === 'disabled' ? !a.enabled : S.accountStatus === 'ready' ? a.enabled : S.accountStatus === 'login_required' ? accountNeedsSignIn(a) : a.enabled && a.status === S.accountStatus)) && (!S.accountQuickFilter || (S.accountQuickFilter === 'ready' ? accountRoutingEligible(a) : accountHasAttention(a))) && (!S.accountCategory || accountAttentionReasons(a).some(r => r.category === S.accountCategory)));
}
function accountCurrentUsagePct(a) {
  const q = a?.quota || {}, matches = (q.usageRows || []).filter(r => quotaRowIdentity(r) === 'current');
  if (matches.length !== 1) return null;
  const row = matches[0];
  return q.source === 'official' && q.provider === 'google-robin' && row.percentMeaning === 'used' && finite(row.providerPercent) ? Math.max(0, Math.min(100, row.providerPercent)) : null;
}
function sortAccounts(list) {
  if (S.accountSort === 'default' || list.length <= 1) return list;
  const copy = [...list];
  if (S.accountSort === 'name') return copy.sort((a, b) => accountDisplayName(a).localeCompare(accountDisplayName(b), S.lang, { numeric: true, sensitivity: 'base' }) || a.id.localeCompare(b.id));
  const dir = S.accountSort === 'usage_desc' ? -1 : 1;
  return copy.sort((a, b) => {
    const ua = accountCurrentUsagePct(a), ub = accountCurrentUsagePct(b);
    if (ua === null && ub === null) return 0;
    if (ua === null) return 1;
    if (ub === null) return -1;
    return (ua - ub) * dir;
  });
}
function accountDisplayPlan(all = S.accounts || []) {
  const filtered = sortAccounts(filteredAccounts(all));
  const groups = S.accountGroupByPlan && filtered.length > 0
    ? SUBSCRIPTION_GROUP_ORDER.map(tier => ({ tier, items: filtered.filter(a => accountSubscriptionKey(a) === tier) })).filter(g => g.items.length > 0)
    : [];
  const signature = S.accountGroupByPlan
    ? groups.flatMap(g => g.items.map(a => `${g.tier}:${a.id}`))
    : filtered.map(a => `flat:${a.id}`);
  return { filtered, groups, signature };
}
function reconcileAccountList({ updateQuotas = false, jobResults = null } = {}) {
  const planFilters = $('account-plan-filters');
  if (planFilters) planFilters.replaceWith(planFilterPills());
  const resultsHost = $('accounts-results');
  if (!resultsHost) return;
  const rendered = [...resultsHost.querySelectorAll('[data-account-card]')].map(n => `${n.closest('[data-plan-group]')?.dataset.planGroup || 'flat'}:${n.dataset.accountCard}`);
  const { signature } = accountDisplayPlan(S.accounts || []);
  const sameStructure = rendered.length === signature.length && rendered.every((sig, idx) => sig === signature[idx]);
  if (!sameStructure) {
    resultsHost.replaceChildren(accountResults());
    return;
  }
  if (updateQuotas && Array.isArray(jobResults)) {
    for (const result of jobResults) {
      if (!['updated', 'missing', 'failed', 'skipped'].includes(result.status)) continue;
      const account = S.accounts?.find(a => a.id === result.accountId);
      const target = document.querySelector(`[data-daily-quota="${CSS.escape(result.accountId)}"]`);
      if (account && target) target.replaceWith(dailyQuota(account));
    }
  }
  syncGroupSummaryMetrics();
}

// Label identity, never row position, group number or sourcePath, determines the slots.
function quotaRowIdentity(row) {
  const label = typeof row?.label === 'string' ? row.label.normalize('NFKC').trim().toLowerCase().replace(/[\s_-]+/g, ' ') : '';
  return label === 'current usage' ? 'current' : label === 'weekly limit' ? 'weekly' : null;
}
function dailyQuota(a) {
  const q = a.quota || {}, rows = q.usageRows || [], dataAt = q.usageUpdatedAt || (rows.length ? q.updatedAt : null);
  return el('div', { class: 'daily-quota', 'data-daily-quota': a.id }, ['current', 'weekly'].map(identity => {
    const matches = rows.filter(row => quotaRowIdentity(row) === identity), row = matches.length === 1 ? matches[0] : null;
    const used = row && q.source === 'official' && q.provider === 'google-robin' && row.percentMeaning === 'used';
    const pct = row && used && finite(row.providerPercent) ? Math.max(0, Math.min(100, row.providerPercent)) : null;
    const barTone = pct === null ? '' : pct >= 92 ? 'rose' : pct >= 75 ? 'amber' : '';
    return el('section', { class: 'daily-slot', 'data-slot': identity }, el('h3', {}, identity === 'current' ? L('Current usage', '目前用量') : L('Weekly limit', '每週限額')),
      el('strong', { class: 'daily-value number' }, pct !== null ? `${num(row.providerPercent)}%` : t('unknown'), el('small', {}, pct !== null ? L(' used', ' 已用') : '')),
      pct !== null && el('div', { class: 'daily-bar', 'aria-hidden': true }, el('span', { class: barTone || null, style: `width:${pct}%` })),
      row?.providerTimestamp && row.timestampMeaning === 'window_refresh' && el('small', { class: 'daily-window' }, L('Updates ', '額度更新 '), el('time', { datetime: row.providerTimestamp, title: L('Update time does not guarantee a full refill.', '額度更新時間不代表一定補滿。') }, new Intl.DateTimeFormat(S.lang, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(row.providerTimestamp)))));
  }), el('small', { class: 'daily-data-time', 'data-usage-observed-at': dataAt || '' }, (isQuotaRefreshError(a.id) || q.status === 'error') ? rows.length ? L('Update failed · showing saved data', '更新失敗 · 顯示已儲存資料') : L('Update failed · no saved usage', '更新失敗 · 尚未有已儲存用量') : q.status === 'missing' && rows.length ? L('No newer usage · showing saved data', '未有新用量 · 顯示已儲存資料') : dataAt ? L('Data ', '資料 ') + date(dataAt) : L('No usage data yet', '尚未有用量資料')));
}

function accountInitials(a) {
  const parts = String(a.label || a.id || '?').trim().split(/[\s._-]+/).filter(Boolean);
  return (parts.length >= 2 ? parts[0][0] + parts[1][0] : (parts[0] || '?').slice(0, 2)).toUpperCase();
}
function accountModelChips(a) {
  const models = S.overview?.models || ['gemini-helium', 'gemini-neon', 'gemini-carbon', 'gemini-auto'];
  const states = a.modelStates || {};
  return el('div', { class: 'model-chips', 'aria-label': L('Model verification summary', '模型驗證摘要') }, models.map(m => {
    const st = states[m]?.state || 'unverified';
    const planExcluded = modelExcludedByPlan(a, m);
    const short = m === 'gemini-helium' ? 'helium' : m === 'gemini-auto' ? 'auto' : m === 'gemini-neon' ? 'neon' : m === 'gemini-carbon' ? 'carbon' : m;
    const cls = planExcluded ? 'unavailable' : st === 'verified' ? 'ok' : ['rejected', 'blocked'].includes(st) ? 'rejected' : '';
    const title = planExcluded ? `${m}: ${planExcludedLabel(a, m)}` : `${m}: ${modelStateLabel(st)}`;
    return el('span', { class: `m-chip ${cls}`.trim(), title, 'data-model-chip': m, ...(planExcluded ? { 'data-plan-excluded': 'true' } : {}) }, el('i', { 'aria-hidden': true }), short);
  }));
}
function poolCurrentWindowSummary(all = S.accounts || []) {
  const active = all.filter(a => a.enabled && !accountNeedsSignIn(a));
  const source = active.length ? active : all;
  const usages = [];
  let nextRefresh = null;
  for (const a of source) {
    const pct = accountCurrentUsagePct(a);
    if (pct !== null) usages.push(pct);
    const matches = (a.quota?.usageRows || []).filter(r => quotaRowIdentity(r) === 'current');
    if (matches.length === 1 && matches[0].providerTimestamp && matches[0].timestampMeaning === 'window_refresh') {
      const ts = Date.parse(matches[0].providerTimestamp);
      if (Number.isFinite(ts) && (!nextRefresh || ts < nextRefresh)) nextRefresh = ts;
    }
  }
  return {
    usages,
    avgUsed: usages.length ? usages.reduce((sum, v) => sum + v, 0) / usages.length : null,
    nextRefresh,
  };
}
function poolPulseGrid() {
  const all = S.accounts || [];
  const routable = all.filter(accountRoutingEligible).length;
  const proCount = all.filter(a => ['pro', 'ultra'].includes(accountSubscriptionKey(a))).length;
  const attnCount = all.filter(accountHasAttention).length;
  const { usages: currentUsages, avgUsed, nextRefresh } = poolCurrentWindowSummary(all);
  const m = S.overview?.metrics || { requests: 0, errors: 0, successRate: null, p50Ms: null, p95Ms: null };
  const sample = (S.overview?.requests || []).filter(r => finite(r.durationMs) && r.durationMs >= 0).slice(0, 26).reverse();
  const maxMs = Math.max(1, ...sample.map(r => r.durationMs));
  return el('section', { class: 'pulse-grid', id: 'pool-pulse', 'aria-label': L('Account summary', '帳戶概覽', '账户概览') },
    el('article', { class: 'pulse-card' },
      el('div', { class: 'pulse-head' }, el('span', {}, L('AVAILABLE ACCOUNTS', '可用帳戶', '可用账户')), badge(routable > 0 ? L('Ready', '就緒') : L('Unavailable', '暫不可用'), routable > 0 ? 'teal' : 'amber', true)),
      el('div', { class: 'pulse-main' }, el('span', { class: 'pulse-value number' }, num(routable), el('small', {}, ` / ${num(all.length)}`)), el('span', { class: 'pulse-sub' }, L(`${proCount} Pro+ · ${attnCount} attention`, `${proCount} Pro+ · ${attnCount} 需關注`))),
      el('div', { class: 'segmented-bar', 'aria-hidden': true }, all.length ? all.map(a => el('span', { style: `width:${100 / all.length}%;background:${!a.enabled && !accountHasAttention(a) ? 'var(--subtle)' : accountHasAttention(a) ? 'var(--amber)' : accountRoutingEligible(a) ? 'var(--teal)' : accountAtCapacity(a) ? 'var(--accent)' : 'var(--subtle)'}` })) : el('span', { style: 'width:100%;background:var(--border)' }))),
    el('article', { class: 'pulse-card' },
      el('div', { class: 'pulse-head' }, el('span', {}, L('AVERAGE USAGE', '本期平均用量', '本期平均用量')), mono('GetUsageInfo')),
      el('div', { class: 'pulse-main' }, el('span', { class: 'pulse-value number' }, avgUsed !== null ? `${num(avgUsed)}%` : t('unknown')), el('span', { class: 'pulse-sub' }, nextRefresh ? L('Resets ', '重設時間：', '重置时间：') + date(nextRefresh, true) : L('No reset time yet', '未有重設時間', '暂无重置时间'))),
      el('div', { class: 'segmented-bar', 'aria-hidden': true }, currentUsages.length ? currentUsages.map((pct, idx) => el('span', { style: `width:${pct / Math.max(1, currentUsages.length)}%;background:${idx % 2 ? 'var(--teal)' : 'var(--accent)'}` })) : el('span', { style: 'width:100%;background:var(--border)' }))),
    el('article', { class: 'pulse-card' },
      el('div', { class: 'pulse-head' }, el('span', {}, L('REQUESTS', '請求統計', '请求统计')), el('span', { class: 'mono pulse-accent' }, m.requests > 0 && finite(m.successRate) ? `${num(m.successRate)}% OK` : L('No samples', '未有樣本'))),
      el('div', { class: 'pulse-main' }, el('span', { class: 'pulse-value number' }, num(m.requests), el('small', {}, L(' reqs', ' 請求'))), el('span', { class: 'pulse-sub number' }, sample.length ? `P50 ${duration(m.p50Ms)} · P95 ${duration(m.p95Ms)}` : L('No timing data yet', '未有耗時資料', '暂无耗时数据'))),
      el('div', { class: 'spark-bars', 'aria-hidden': true }, sample.length ? sample.map(r => el('i', { class: Number(r.status) >= 400 ? 'err' : null, style: `height:${Math.max(14, Math.round((r.durationMs / maxMs) * 100))}%` })) : el('i', { style: 'height:18%;opacity:0.25' }))),
    historyPulse());
}

function clearAccountCardSelection() {
  document.querySelectorAll('.daily-account.is-selected').forEach(n => n.classList?.remove('is-selected'));
  document.querySelectorAll('.account-drawer-trigger[aria-expanded="true"]').forEach(n => n.setAttribute('aria-expanded', 'false'));
}
function syncAccountRouteHash(accountId = '', model = '') {
  if (S.route !== 'accounts') return;
  const nextHash = accountId
    ? routeHash('accounts', { account: accountId, ...(model ? { model } : {}) })
    : (location.hash ? '#accounts' : '');
  if (location.hash === nextHash) return;
  const nextUrl = new URL(location.href);
  nextUrl.hash = nextHash;
  if (typeof history !== 'undefined' && typeof history.replaceState === 'function') {
    history.replaceState(null, '', `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`);
  } else {
    location.hash = nextHash;
    location.href = nextUrl.href;
  }
}
function openAccountDrawer(id) {
  const account = (S.accounts || []).find(a => a.id === id);
  if (S.route !== 'accounts' || !account) return;
  collapsedPlanGroups.delete(accountSubscriptionKey(account));
  const captured = !S.selectedAccountId ? captureFocus() : null;
  S.drawerReturnFocus = captured && !captured.inDrawer
    ? captured
    : { selector: `[data-action="open-drawer"][data-id="${CSS.escape(id)}"]`, inDrawer: false };
  S.selectedAccountId = id;
  S.pendingAccountLookup = '';
  S.pendingRouteFocus = false;
  S.deepLink = { ...S.deepLink, account: id, model: '' };
  syncAccountRouteHash(id);
  hooks.updateContent();
  $('account-drawer')?.focus({ preventScroll: true });
}
function closeAccountDrawer(restore = true) {
  const closedId = S.selectedAccountId;
  const saved = S.drawerReturnFocus;
  S.selectedAccountId = '';
  S.drawerReturnFocus = null;
  if (restore) {
    S.pendingAccountLookup = '';
    S.pendingRouteFocus = false;
    if (S.deepLink?.account) {
      S.deepLink.account = '';
      S.deepLink.model = '';
    }
    syncAccountRouteHash('');
  }
  setBackgroundInert(false);
  const backdrop = $('drawer-backdrop'), drawer = $('account-drawer');
  if (backdrop) backdrop.hidden = true;
  if (drawer) { drawer.hidden = true; delete drawer.dataset.accountId; drawer.removeAttribute('role'); drawer.removeAttribute('aria-modal'); drawer.replaceChildren(); }
  if (closedId) {
    clearAccountCardSelection();
    if (restore && S.authenticated && !$('action-dialog')?.open) {
      restoreFocus(saved);
      if (!document.activeElement || document.activeElement === document.body || drawer?.contains(document.activeElement)) {
        const closedAcc = (S.accounts || []).find(item => item.id === closedId);
        const cardBtn = document.querySelector(`[data-action="open-drawer"][data-id="${CSS.escape(closedId)}"]`);
        const summaryBtn = closedAcc ? $(`plan-group-summary-${accountSubscriptionKey(closedAcc)}`) : null;
        const fallback = (cardBtn?.getClientRects?.().length ? cardBtn : null)
          || (summaryBtn?.getClientRects?.().length ? summaryBtn : null)
          || $('account-search')
          || $('page-title')
          || $('main');
        fallback?.focus({ preventScroll: true });
      }
    }
  }
}
document.addEventListener('keydown', event => {
  if (!S.selectedAccountId || $('action-dialog')?.open) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeAccountDrawer(true);
    return;
  }
  if (event.key === 'Tab') {
    const drawer = $('account-drawer');
    if (!drawer || drawer.hidden) return;
    const focusables = [...document.querySelectorAll('#account-drawer a[href], #account-drawer button:not([disabled]), #account-drawer input:not([disabled]), #account-drawer select:not([disabled]), #account-drawer textarea:not([disabled]), #account-drawer summary, #account-drawer [tabindex]:not([tabindex="-1"])')]
      .filter(node => node.getClientRects().length);
    if (!focusables.length) {
      event.preventDefault();
      drawer.focus({ preventScroll: true });
      return;
    }
    const first = focusables[0], last = focusables[focusables.length - 1];
    if (!drawer.contains(document.activeElement)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus({ preventScroll: true });
    } else if (event.shiftKey && (document.activeElement === first || document.activeElement === drawer)) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus({ preventScroll: true });
    }
  }
});

function termsEvidenceView(value) {
  if (!value || !['version', 'accept'].includes(value.operation)) return null;
  const http = Number.isSafeInteger(value.upstreamHttpStatus) ? value.upstreamHttpStatus : '—', grpc = Number.isSafeInteger(value.grpcStatus) ? value.grpcStatus : '—';
  return el('div', { class: 'form-stack', 'data-tos-evidence': '' }, el('strong', {}, value.operation === 'version' ? L('Failed step: read terms version', '失敗步驟：讀取條款版本') : L('Failed step: accept terms', '失敗步驟：接受條款')), mono(`Google HTTP ${http} · gRPC ${grpc}`), typeof value.upstreamMessage === 'string' && value.upstreamMessage && el('pre', { tabindex: '0', 'data-tos-message': '' }, value.upstreamMessage.slice(0, 2048)));
}

function renderAccountDrawer() {
  const backdrop = $('drawer-backdrop'), drawer = $('account-drawer');
  if (!backdrop || !drawer) return;
  if (!S.authenticated || S.route !== 'accounts' || !S.selectedAccountId || S.accounts === null) {
    if (!S.authenticated || S.route !== 'accounts' || !S.selectedAccountId) {
      S.selectedAccountId = '';
      S.pendingAccountLookup = '';
      S.drawerReturnFocus = null;
      clearAccountCardSelection();
    }
    setBackgroundInert(false);
    backdrop.hidden = true; drawer.hidden = true; delete drawer.dataset.accountId; drawer.removeAttribute('role'); drawer.removeAttribute('aria-modal'); drawer.replaceChildren();
    return;
  }
  const a = S.accounts.find(item => item.id === S.selectedAccountId);
  if (!a) {
    if ((S.loading || S.pendingAccountLookup === S.selectedAccountId) && S.deepLink?.account === S.selectedAccountId) {
      setBackgroundInert(false);
      backdrop.hidden = true; drawer.hidden = true; delete drawer.dataset.accountId; drawer.removeAttribute('role'); drawer.removeAttribute('aria-modal'); drawer.replaceChildren();
      return;
    }
    const vanishedId = S.selectedAccountId;
    S.selectedAccountId = '';
    S.pendingAccountLookup = '';
    S.drawerReturnFocus = null;
    if (S.deepLink?.account === vanishedId) {
      S.deepLink.account = '';
      S.deepLink.model = '';
    }
    syncAccountRouteHash('');
    clearAccountCardSelection();
    setBackgroundInert(false);
    backdrop.hidden = true; drawer.hidden = true; delete drawer.dataset.accountId; drawer.removeAttribute('role'); drawer.removeAttribute('aria-modal'); drawer.replaceChildren();
    if (S.authenticated && !$('action-dialog')?.open && (!document.activeElement || document.activeElement === document.body || drawer.contains(document.activeElement))) {
      ($('account-search') || $('page-title') || $('main'))?.focus({ preventScroll: true });
    }
    return;
  }
  if (S.pendingAccountLookup === a.id) S.pendingAccountLookup = '';
  const prevBody = !drawer.hidden && drawer.dataset.accountId === a.id ? $('drawer-body') : null;
  const prevScrollTop = prevBody?.scrollTop || 0;
  drawer.dataset.accountId = a.id;
  setBackgroundInert(true);
  backdrop.hidden = false;
  backdrop.onclick = () => closeAccountDrawer(true);
  drawer.hidden = false;
  drawer.setAttribute('role', 'dialog');
  drawer.setAttribute('aria-modal', 'true');
  drawer.setAttribute('tabindex', '-1');
  const tierKey = accountSubscriptionKey(a);
  if (collapsedPlanGroups.delete(tierKey)) {
    const groupNode = document.querySelector(`details.plan-group[data-plan-group="${tierKey}"]`);
    if (groupNode) { groupNode.open = true; syncGroupsToggleAllButton(); }
  }
  const plan = tierKey !== 'unknown' ? subscriptionLabel(a.subscription) : '';
  const routingLabel = accountRoutingLabel(a);
  const { addAccount } = hooks;
  const drawerBody = el('div', { class: 'drawer-body', id: 'drawer-body' },
    el('section', { class: 'drawer-section' },
      el('h3', { class: 'drawer-section-title' }, L('Account Overview & Routing', '帳戶概覽與路由')),
      definition([
        [L('Account ID', '帳戶識別碼'), mono(a.id)],
        [L('Authentication', '登入驗證'), t(a.authenticationStatus || 'unknown')],
        [t('status'), accountStatus(a)],
        [L('Request routing', '請求路由'), routingLabel],
        [L('Requests / failures / in flight', '請求／失敗／執行中'), `${a.requests ?? '—'} / ${a.failures ?? '—'} / ${a.inFlight ?? '—'}`],
        [L('Last used', '上次使用'), date(a.lastUsedAt)],
      ]),
      el('div', { id: `drawer-raw-paths-${a.id}` }, accountRawRowIdentities(a))),
    accountQuotaView(a),
    accountSubscriptionView(a),
    accountPrivacyView(a),
    accountConversationsDangerView(a),
    el('section', { class: 'account-models', id: `account-models-${a.id}`, tabindex: '-1' }, el('h3', {}, L('Model Access & Verification', '模型存取與驗證')), accountModelStates(a)),
    accountModelTelemetryView(a),
    el('section', { class: 'drawer-section' },
      el('h3', { class: 'drawer-section-title' }, L('Gemini Main-Service Terms', 'Gemini 主服務條款')),
      accountTermsView(a)),
    a.terms?.status === 'error' && termsEvidenceView(a.terms.evidence),
    a.lastError && el('div', { 'data-account-upstream-error': a.id }, upstreamErrorView(a.lastError.nativeEvidence, a.lastError.status)));
  drawer.replaceChildren(
    el('div', { class: 'drawer-head' },
      el('div', {},
        el('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' }, el('h2', { id: 'drawer-title', style: 'margin:0;font-size:15.5px' }, accountDisplayName(a)), plan && el('span', { class: 'plan-pill', 'data-plan-tier': accountSubscriptionKey(a) }, plan), accountStatus(a)),
        el('div', { class: 'mono muted', style: 'font-size:11px;margin-top:4px' }, L(`${a.id} · ${a.requests ?? '—'} reqs · ${a.failures ?? '—'} errors · ${a.inFlight ?? '—'} in flight`, `${a.id} · ${a.requests ?? '—'} 請求 · ${a.failures ?? '—'} 錯誤 · ${a.inFlight ?? '—'} 執行中`))),
      btn(`✕ ${t('close')}`, () => closeAccountDrawer(true), { id: 'drawer-close', class: 'compact' })),
    drawerBody,
    el('div', { class: 'drawer-foot' },
      el('div', { class: 'row' },
        btn(L('Sign in again', '重新登入', '重新登录'), addAccount, { id: 'drawer-reconnect', class: `compact${accountAuthBroken(a) ? ' reconnect-btn' : ''}`, 'data-action': 'reconnect-account', 'data-id': a.id, disabled: Boolean(OAuth.attempt) }),
        btn(t('rename'), () => renameAccount(a), { id: 'drawer-rename', class: 'compact', 'data-action': 'rename-account', 'data-id': a.id })),
      btn(L('Remove local secrets', '移除本機秘密'), () => removeAccount(a), { id: 'drawer-remove', class: 'compact danger', 'data-action': 'remove-account', 'data-id': a.id })));
  if (prevScrollTop > 0) drawerBody.scrollTop = prevScrollTop;
}

function quickFilterPills() {
  const all = S.accounts || [];
  const readyCount = all.filter(accountRoutingEligible).length;
  const attnCount = all.filter(accountHasAttention).length;
  const setQuickFilter = mode => {
    S.accountQuickFilter = mode === 'all' ? '' : mode;
    S.accountStatus = ''; S.accountCategory = ''; S.accountAttention = false;
    hooks.updateContent();
  };
  const activePill = S.accountQuickFilter || (!S.accountStatus && !S.accountCategory && !S.accountAttention ? 'all' : '');
  return el('div', { class: 'filter-pills', id: 'account-quick-filters', role: 'group', 'aria-label': L('Quick account filters', '快速帳戶篩選') },
    btn(`${L('All', '全部')} (${all.length})`, () => setQuickFilter('all'), { id: 'quick-filter-all', class: `filter-pill${activePill === 'all' ? ' active' : ''}`, 'aria-pressed': String(activePill === 'all') }),
    btn(`${L('Ready', '就緒')} (${readyCount})`, () => setQuickFilter('ready'), { id: 'quick-filter-ready', class: `filter-pill${activePill === 'ready' ? ' active' : ''}`, 'aria-pressed': String(activePill === 'ready') }),
    btn(`${L('Attention', '需關注')} (${attnCount})`, () => setQuickFilter('attention'), { id: 'quick-filter-attention', class: `filter-pill${activePill === 'attention' ? ' active' : ''}`, 'aria-pressed': String(activePill === 'attention') }));
}

function planFilterPills() {
  const all = S.accounts || [];
  const counts = new Map();
  for (const a of all) { const k = accountSubscriptionKey(a); counts.set(k, (counts.get(k) || 0) + 1); }
  const setPlan = plan => { S.accountPlan = plan; hooks.updateContent(); };
  const tiers = SUBSCRIPTION_GROUP_ORDER.filter(k => (counts.get(k) || 0) > 0 || S.accountPlan === k);
  return el('div', { class: 'filter-pills plan-filter-pills', id: 'account-plan-filters', role: 'group', 'aria-label': L('Filter by subscription plan', '按訂閱方案篩選', '按订阅方案筛选') },
    btn(`${L('All', '全部', '全部')} (${all.length})`, () => setPlan(''), { id: 'plan-filter-all', class: `filter-pill${!S.accountPlan ? ' active' : ''}`, 'aria-pressed': String(!S.accountPlan) }),
    tiers.map(tier => btn(`${subscriptionGroupLabel(tier, true)} (${counts.get(tier) || 0})`, () => setPlan(S.accountPlan === tier ? '' : tier), {
      id: `plan-filter-${tier}`,
      class: `filter-pill${S.accountPlan === tier ? ' active' : ''}`,
      'data-plan-tier': tier,
      'aria-pressed': String(S.accountPlan === tier),
    })));
}
function groupAvgUsage(items) {
  const vals = items.map(accountCurrentUsagePct).filter(v => v !== null);
  return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null;
}
function syncGroupsToggleAllButton() {
  const toggle = $('account-groups-toggle-all');
  if (!toggle) return;
  const groups = [...document.querySelectorAll('#accounts-results details.plan-group')];
  toggle.setAttribute('aria-expanded', String(groups.length > 0 && groups.every(g => g.open)));
}
function syncGroupSummaryMetrics() {
  for (const g of document.querySelectorAll('#accounts-results details.plan-group')) {
    const tier = g.dataset?.planGroup;
    if (!tier) continue;
    const items = filteredAccounts(S.accounts || []).filter(a => accountSubscriptionKey(a) === tier);
    const avg = groupAvgUsage(items), node = g.querySelector('.plan-group-avg');
    if (node) { node.textContent = avg !== null ? `${L('Avg', '平均', '平均')} ${num(avg)}%` : ''; node.hidden = avg === null; }
  }
}

function accountsPage() {
  const models = S.overview?.models || [];
  if (!models.includes(S.testModel)) S.testModel = models.includes('gemini-helium') ? 'gemini-helium' : (models[0] || '');
  return [S.accountNotice && notice(S.accountNotice, '', { id: 'account-onboarding-note' }), S.accountNotice && link('keys', L('Next: create a caller key →', '下一步：建立呼叫端金鑰 →'), { class: 'button' }),
    poolPulseGrid(),
    memoryPanel(),
    el('section', { class: 'accounts-command', 'aria-label': L('Account controls', '帳戶控制項') },
      el('div', { class: 'refresh-strip' }, el('p', { id: 'bulk-status', class: 'help', role: 'status', 'aria-live': 'polite', 'data-state': S.bulkError || S.bulkJob?.failed ? 'error' : S.bulkBusy ? 'running' : 'idle' }, bulkStatusText()), autoRefreshControl()),
      el('div', { class: 'daily-filters' },
        el('label', { class: 'search', for: 'account-search' }, L('Search accounts', '搜尋帳戶'), el('span', { class: 'search-input-wrap' }, icon('search'), el('input', { id: 'account-search', type: 'search', value: S.accountQuery, placeholder: L('Name, email, or plan', '名稱、電郵或方案', '名称、邮箱或方案'), onInput: event => { S.accountQuery = event.target.value; $('accounts-results').replaceChildren(accountResults()); } }))),
        quickFilterPills(),
        el('label', { for: 'account-status' }, t('status'), select('account-status', [['', L('All accounts', '全部帳戶')], ['ready', L('Enabled', '已啟用')], ['disabled', t('disabled')], ['login_required', L('Sign-in needed', '需要登入')]], S.accountStatus, value => { S.accountQuickFilter = ''; S.accountStatus = value; hooks.updateContent(); })),
        el('label', { for: 'account-sort' }, L('Sort', '排序', '排序'), select('account-sort', [['default', L('Default order', '預設順序', '默认顺序')], ['usage_asc', L('Usage: low → high', '用量：低 → 高', '用量：低 → 高')], ['usage_desc', L('Usage: high → low', '用量：高 → 低', '用量：高 → 低')], ['name', L('Name A → Z', '名稱 A → Z', '名称 A → Z')]], S.accountSort, value => { S.accountSort = value; savePref('gemini_account_sort', value); $('accounts-results').replaceChildren(accountResults()); }))),
      el('div', { class: 'command-subbar' },
        el('div', { class: 'command-plan-row' },
          planFilterPills(),
          btn(L('Group by plan', '按訂閱分組', '按订阅分组'), () => { S.accountGroupByPlan = !S.accountGroupByPlan; savePref('gemini_account_group_plan', String(S.accountGroupByPlan)); hooks.updateContent(); }, { id: 'account-group-toggle', class: `compact group-toggle${S.accountGroupByPlan ? ' active' : ''}`, 'aria-pressed': String(S.accountGroupByPlan) })),
        el('label', { class: 'command-test-group', for: 'account-test-model' }, L('Model for Test', '測試模型'), select('account-test-model', models.map(m => [m, m]), S.testModel, value => { S.testModel = value; $('accounts-results').replaceChildren(accountResults()); })))),
    el('div', { id: 'accounts-results' }, accountResults()),
    hooks.bottomDeck()];
}

function accountCard(a, i) {
  const model = S.testModel, result = modelTests.get(`${a.id}:${model}`), blocked = a.routingAllowed === false || a.authenticationStatus !== 'signed_in';
  return el('article', { class: `account-card panel daily-account${S.selectedAccountId === a.id ? ' is-selected' : ''}`, id: `account-card-${a.id}`, tabindex: '-1', 'data-account-card': a.id, style: `--account-stagger:${Math.min(i, 5) * 24}ms`, 'aria-label': accountDisplayName(a) },
    el('div', { class: 'daily-account-main' },
      el('div', { class: 'daily-identity' },
        el('div', { class: 'identity-row' },
          el('span', { class: 'avatar', 'aria-hidden': true }, accountInitials(a)),
          el('div', { class: 'identity-copy' },
            el('button', { type: 'button', class: 'identity-title-btn', 'data-action': 'open-drawer-title', 'data-id': a.id, onClick: () => openAccountDrawer(a.id) }, el('h2', {}, accountDisplayName(a))),
            el('div', { class: 'daily-identity-meta' }, accountStatusStrip(a), accountNeedsSignIn(a) && el('small', { class: 'identity-flag amber' }, L('Sign-in needed', '需要重新登入')), a.routingAllowed === false && el('small', { class: 'identity-flag muted', 'data-routing-excluded': '' }, L('Not used for requests', '不會用於請求')), accountModelChips(a))))),
      btn(t(a.enabled ? 'disable' : 'enable'), () => toggleAccount(a), { class: 'enabled-switch', role: 'switch', 'aria-checked': String(a.enabled), 'data-action': 'toggle-account', 'data-id': a.id, 'aria-label': `${t(a.enabled ? 'disable' : 'enable')} ${accountDisplayName(a)}` }),
      dailyQuota(a),
      el('div', { class: 'daily-test' },
        btn(result?.status === 'busy' ? L('Testing…', '測試中…') : 'Test', () => testAccountModel(a, model), { class: 'compact', 'data-action': 'test-model', 'data-id': a.id, 'data-model': model, disabled: blocked || !model || result?.status === 'busy', title: blocked ? L('Sign in to test. Routing exclusions still apply.', '請登入以測試，路由排除仍然適用。') : L('Sends one model request; may use quota.', '發送一次模型請求，可能消耗配額。') }),
        el('small', { role: 'status', 'data-model-test-result': '', title: result?.error || '' }, result?.status === 'ok' ? 'OK' : result?.status === 'fail' ? L('Failed', '失敗') : L('Uses quota', '消耗配額')))),
    accountReconnectView(a),
    accountTermsView(a),
    btn([el('span', {}, L('More / details', '更多／詳細資料')), el('span', { class: 'drawer-trigger-arrow', 'aria-hidden': 'true' }, '›')], () => openAccountDrawer(a.id), {
      class: 'account-drawer-trigger',
      'data-action': 'open-drawer',
      'data-id': a.id,
      'aria-haspopup': 'dialog',
      'aria-controls': 'account-drawer',
      'aria-expanded': String(S.selectedAccountId === a.id),
      'aria-label': L('More / details for ', '更多／詳細資料：') + accountDisplayName(a),
    }));
}

function accountResults() {
  const all = S.accounts || [], { filtered, groups } = accountDisplayPlan(all);
  const categoryChip = S.accountCategory && el('div', { class: 'filter-chips account-category-bar', id: 'account-category-filter', 'data-account-category': S.accountCategory, role: 'region', 'aria-label': L('Active category filter', '生效分類篩選') },
    badge(`${L('Category', '分類')}: ${accountCategoryLabel(S.accountCategory)}`, ({ action: 'rose', pause: 'amber', freshness: 'violet' })[S.accountCategory] || '', true),
    btn(`${L('Clear category filter', '清除分類篩選')} ×`, clearAccountCategory, { id: 'clear-account-category', class: 'compact', 'data-action': 'clear-account-category' }));
  const allOpen = groups.length > 0 && groups.every(g => !collapsedPlanGroups.has(g.tier));
  const toggleAllBtn = groups.length >= 2 && el('button', {
    type: 'button',
    id: 'account-groups-toggle-all',
    class: 'compact quiet groups-toggle-all',
    'data-action': 'toggle-all-groups',
    'aria-expanded': String(allOpen),
    onClick: event => {
      const expand = event.currentTarget.getAttribute('aria-expanded') !== 'true';
      for (const node of document.querySelectorAll('#accounts-results details.plan-group')) {
        node.open = expand;
        if (expand) collapsedPlanGroups.delete(node.dataset.planGroup); else collapsedPlanGroups.add(node.dataset.planGroup);
      }
      event.currentTarget.setAttribute('aria-expanded', String(expand));
    },
  }, el('span', { class: 'expand' }, L('Expand all', '全部展開', '全部展开')), el('span', { class: 'collapse' }, L('Collapse all', '全部收合', '全部收起')));
  const emptyNode = !filtered.length && el('div', { class: 'panel' }, empty(all.length ? t('noMatch') : L('No accounts connected', '尚未連接帳戶'), all.length ? L('Try another search or clear filters.', '請嘗試其他搜尋或清除篩選。') : L('Choose Google sign-in to add your first account.', '選擇 Google 登入以新增第一個帳戶。')), all.length > 0 && btn(L('Clear filters', '清除篩選'), () => { S.accountQuery = ''; S.accountStatus = ''; S.accountCategory = ''; S.accountAttention = false; S.accountQuickFilter = ''; S.accountPlan = ''; hooks.updateContent(); }, { id: 'clear-account-filters', class: 'account-clear' }));
  let idx = 0;
  return el('div', { class: 'account-list' }, categoryChip,
    el('div', { class: 'account-results-bar' }, el('p', { class: 'account-count', role: 'status' }, L(`${filtered.length} of ${all.length} accounts`, `${all.length} 個帳戶中顯示 ${filtered.length} 個`)), toggleAllBtn),
    emptyNode || (S.accountGroupByPlan
      ? groups.map(({ tier, items }) => {
        const readyCount = items.filter(accountRoutingEligible).length, avg = groupAvgUsage(items);
        return el('details', { class: 'plan-group', 'data-plan-group': tier, 'data-plan-tier': tier, open: !collapsedPlanGroups.has(tier), onToggle: event => {
          if (!event.currentTarget.isConnected) return;
          if (event.currentTarget.open) collapsedPlanGroups.delete(tier); else collapsedPlanGroups.add(tier);
          syncGroupsToggleAllButton();
        } },
          el('summary', { id: `plan-group-summary-${tier}`, class: 'plan-group-summary' },
            el('span', { class: 'plan-group-dot', 'aria-hidden': true }),
            el('span', { class: 'plan-group-title' }, subscriptionGroupLabel(tier, false)),
            el('span', { class: 'plan-group-meta number' },
              el('span', { class: 'plan-group-count' }, `${items.length} ${items.length === 1 ? L('account', '個帳戶', '个账户') : L('accounts', '個帳戶', '个账户')}`),
              el('span', { class: 'plan-group-ready' }, `${readyCount} ${L('ready', '就緒', '就绪')}`),
              el('span', { class: 'plan-group-avg', hidden: avg === null }, avg !== null ? `${L('Avg', '平均', '平均')} ${num(avg)}%` : ''))),
          el('div', { class: 'plan-group-items' }, items.map(a => accountCard(a, idx++))));
      })
      : filtered.map((a, i) => accountCard(a, i))));
}

function toggleAccount(a) {
  if (S.actionBusy) return;
  S.actionBusy = true;
  return Promise.resolve().then(async () => {
    await api(`/accounts/${encodeURIComponent(a.id)}`, { method: 'PATCH', data: { enabled: !a.enabled } });
    await mutationDone();
  }).catch(error => toast(safeError(error))).finally(() => { S.actionBusy = false; });
}
function renameAccount(a) { labelDialog(L('Rename account', '重新命名帳戶'), L('The verified email is used automatically. You can set a local display name instead; do not enter secrets.', '預設自動使用已驗證電郵，你亦可改用本地顯示名稱，請勿輸入秘密。'), a.label || '', L('Save label', '儲存標籤'), async label => { await api(`/accounts/${encodeURIComponent(a.id)}`, { method: 'PATCH', data: { enabled: Boolean(a.enabled), label } }); await mutationDone(); }); }
function removeAccount(a) {
  confirmDialog(L('Remove local account secrets?', '移除本機帳戶秘密？'), L('This permanently removes this account from the local gateway. It does NOT revoke access at Google. To revoke provider access, manage your Google account personally. This cannot be undone here.', '這會永久從本機閘道移除此帳戶，但不會撤銷 Google 端存取權。如需撤銷供應商存取權，請自行管理 Google 帳戶。此操作無法在此還原。'), `${accountDisplayName(a)} · ${a.id}`, async () => { await api(`/accounts/${encodeURIComponent(a.id)}`, { method: 'DELETE' }); await mutationDone(L('Local account removed.', '已移除本機帳戶。')); }, L('Remove local account', '移除本機帳戶'), true);
}
function accountReconnectView(a) {
  if (!accountNeedsSignIn(a)) return null;
  const { addAccount } = hooks;
  return el('div', { class: 'account-reconnect', 'data-account-reconnect': a.id },
    el('span', { class: 'account-reconnect-copy' },
      badge(L('Sign-in needed', '需要重新登入', '需要重新登录'), 'amber'),
      el('span', {}, L('Google authorization expired or was revoked. Reconnect this account to resume routing.', 'Google 授權已失效或被撤銷，請重新登入此帳戶以恢復路由。', 'Google 授权已失效或被撤销，请重新登录此账号以恢复路由。'))),
    btn(L('Sign in again', '重新登入', '重新登录'), addAccount, { class: 'compact reconnect-btn', 'data-action': 'reconnect-account', 'data-id': a.id, disabled: Boolean(OAuth.attempt), 'aria-label': `${L('Sign in again', '重新登入', '重新登录')} ${accountDisplayName(a)}` }));
}
function accountTermsView(a) {
  const status = a.terms?.status, accepted = status === 'accepted';
  const explanation = accepted ? L('Acceptance recorded here; later changes in the official App are not checked.', '此處已記錄接受；未檢查官方 App 之後的變更。') : L('No acceptance confirmed here. You can accept below or open the official Gemini App, then return and Test. App acceptance is not automatically reflected here.', '此處未確認已接受。您可點擊下方接受，或開啟官方 Gemini App 接受後返回按 Test；App 內的接受不會自動反映於此。');
  return el('div', { class: 'account-terms', 'data-account-terms': a.id },
    el('span', { class: 'account-terms-status', title: explanation }, L('Gemini terms', 'Gemini 條款'), badge(accepted ? L('Acceptance recorded', '已記錄接受') : status === 'error' ? L('Acceptance failed', '接受失敗') : L('Not confirmed', '未確認'), accepted ? 'teal' : status === 'error' ? 'rose' : '', false, { 'data-terms-status': status || 'unknown' })),
    !accepted && btn(L('Accept terms', '接受條款'), () => acceptAccountTerms(a), { class: 'compact', 'data-action': 'accept-terms', 'data-id': a.id, disabled: a.authenticationStatus !== 'signed_in', title: a.authenticationStatus !== 'signed_in' ? L('Sign in first.', '請先登入。') : explanation }),
    !accepted && el('a', { class: 'terms-app-link', 'data-action': 'open-terms-app', 'data-id': a.id, href: 'https://gemini.google.com/', target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer', title: explanation }, L('Use official Gemini App ↗', '到官方 Gemini App 接受 ↗')),
    status === 'error' && el('small', { class: 'terms-error', role: 'status' }, L('Not recorded as accepted. Retry explicitly, or accept in the official App.', '未記錄為已接受。請重試，或到官方 App 接受。')));
}
function acceptAccountTerms(a) {
  openDialog(L('Accept Gemini terms for this account?', '為此帳戶接受 Gemini 條款？'), L('Confirm only if you agree to the Gemini main-service terms. This sends an acceptance to Google for the selected account, not a model request. You can cancel and accept in the official Gemini App instead.', '僅在同意 Gemini 主服務條款時再確認。確認會為所選帳戶向 Google 提交接受，不會發送模型請求。您可取消並自行至官方 Gemini App 接受。'),
    el('div', { class: 'form-stack' }, el('strong', {}, accountDisplayName(a)), el('a', { href: 'https://gemini.google.com/', target: '_blank', rel: 'noopener noreferrer' }, L('Open official Gemini App ↗', '開啟官方 Gemini App ↗')), DEMO && notice(L('Synthetic demo only. No Google request.', '僅為合成示範，不會向 Google 發送請求。'), 'amber')),
    async () => { const epoch = S.epoch; try { await api(`/accounts/${encodeURIComponent(a.id)}/terms/accept`, { method: 'POST', data: { confirmed: true } }); } catch (error) { if (epoch === S.epoch && S.authenticated) await hooks.refresh(); throw error; } if (epoch !== S.epoch) return false; await mutationDone(L('Gemini terms acceptance recorded. No model request sent.', '已記錄接受 Gemini 條款，未發送模型請求。')); }, L('I agree · accept terms', '我同意 · 接受條款'));
}

hooks.renderAccountDrawer = renderAccountDrawer;
hooks.accountModelChips = accountModelChips;
hooks.poolPulseGrid = poolPulseGrid;
hooks.reconcileAccountList = () => reconcileAccountList();

export {
  quotaPending,
  modelTests,
  clearAccountState,
  orderedQuotaRows,
  quotaView,
  quotaRowIdentity,
  startBulkRefresh,
  upstreamErrorView,
  accountModelTelemetryView,
  modelExcludedByPlan,
  planExcludedLabel,
  modelStateLabel,
  accountAttentionReasons,
  accountHasAttention,
  accountCurrentUsagePct,
  filteredAccounts,
  sortAccounts,
  accountModelChips,
  poolCurrentWindowSummary,
  clearAccountCardSelection,
  openAccountDrawer,
  closeAccountDrawer,
  renderAccountDrawer,
  accountsPage,
  termsEvidenceView,
};
