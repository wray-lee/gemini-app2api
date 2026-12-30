'use strict';

import { L, t } from './i18n.js';
import {
  DEMO,
  S,
  OAuth,
  el,
  btn,
  finite,
  num,
  date,
  relativeTime,
  formatResetCountdown,
  formatBytes,
  accountDisplayName,
  accountCoolingDown,
  accountNeedsSignIn,
  hooks,
} from './state.js';
import {
  historyChecks,
  memoryChecks,
  accountStatusStrip,
  accountBusy,
  confirmHistoryChange,
  confirmMemoryChange,
} from './account-privacy.js';

// Label identity, never row position, group number or sourcePath, determines the slots.
function quotaRowIdentity(row) {
  const label = typeof row?.label === 'string' ? row.label.normalize('NFKC').trim().toLowerCase().replace(/[\s_-]+/g, ' ') : '';
  return label === 'current usage' ? 'current' : label === 'weekly limit' ? 'weekly' : null;
}

function compactResetLabel(ts) {
  if (!ts) return '';
  const ms = typeof ts === 'number' ? ts : Date.parse(String(ts));
  if (!Number.isFinite(ms)) return '';
  const diffMs = ms - Date.now();
  if (diffMs <= 0) return L('now', '到期', '到期');
  if (diffMs < 60_000) return '<1m';
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

function dailyQuota(a) {
  const q = a.quota || {}, rows = q.usageRows || [];
  return el('div', { class: 'daily-quota', 'data-daily-quota': a.id }, ['current', 'weekly'].map(identity => {
    const matches = rows.filter(row => quotaRowIdentity(row) === identity), row = matches.length === 1 ? matches[0] : null;
    const used = row && q.source === 'official' && q.provider === 'google-robin' && row.percentMeaning === 'used';
    const pct = row && used && finite(row.providerPercent) ? Math.max(0, Math.min(100, row.providerPercent)) : null;
    const barTone = pct === null ? '' : pct >= 92 ? 'rose' : pct >= 75 ? 'amber' : '';
    const hasReset = Boolean(row?.providerTimestamp && row.timestampMeaning === 'window_refresh');
    const resetShort = hasReset ? compactResetLabel(row.providerTimestamp) : '';
    const resetFull = hasReset ? formatResetCountdown(row.providerTimestamp) : '';
    const slotLabel = identity === 'current' ? L('Now', '目前', '当前') : L('Week', '每週', '每周');
    return el('section', { class: 'daily-slot', 'data-slot': identity },
      el('div', { class: 'daily-slot-head' },
        el('span', { class: 'daily-slot-label' }, slotLabel),
        el('span', { class: 'daily-slot-metric number' },
          el('strong', { class: 'daily-value number' }, pct !== null ? `${num(row.providerPercent)}%` : '—'),
          resetShort && el('time', {
            class: 'daily-reset',
            datetime: row.providerTimestamp,
            title: `${L('Usage window refresh: ', '視窗更新：', '窗口更新：')}${resetFull} · ${L('Update time does not guarantee a full refill.', '額度更新時間不代表一定補滿。', '额度更新时间不代表一定补满。')}`,
          }, `· ${resetShort}`))),
      el('div', { class: `daily-bar${pct === null ? ' is-unknown' : ''}`, 'aria-hidden': true },
        pct !== null && el('span', { class: barTone || null, style: `width:${pct}%` })));
  }));
}

function accountOkCount(a) {
  if (finite(a?.successes)) return Math.max(0, a.successes);
  if (finite(a?.requests) && finite(a?.failures)) {
    const active = finite(a?.inFlight) ? a.inFlight : 0;
    return Math.max(0, a.requests - a.failures - active);
  }
  return null;
}

function accountCardState(a) {
  const needsSignIn = accountNeedsSignIn(a);
  if (needsSignIn) return { tone: 'rose', attention: 'rose' };
  if (!a.enabled) return { tone: 'muted', attention: '' };
  const h = historyChecks.get(a.id), m = memoryChecks.get(a.id);
  const cooling = accountCoolingDown(a);
  const quotaErr = Boolean(hooks.isQuotaRefreshError?.(a.id)) || a.quota?.status === 'error';
  const termsErr = a.terms?.status === 'error';
  if (termsErr) return { tone: 'rose', attention: 'rose' };
  if (cooling || h?.enabled === false || m?.enabled === true || quotaErr) {
    return { tone: 'amber', attention: 'amber' };
  }
  if (a.routingAllowed === false) return { tone: 'muted', attention: '' };
  if (finite(a.inFlight) && a.inFlight > 0) return { tone: 'accent', attention: '' };
  return { tone: 'teal', attention: '' };
}

function accountOutputBytes(a) {
  const matrix = a?.modelTelemetry;
  if (!matrix || typeof matrix !== 'object') return 0;
  let total = 0;
  for (const s of Object.values(matrix)) {
    if (finite(s?.outputBytes) && s.outputBytes > 0) total += s.outputBytes;
  }
  return total;
}

function accountCardReadiness(a) {
  const ok = accountOkCount(a);
  const fail = finite(a.failures) ? Math.max(0, a.failures) : null;
  if (ok !== null && fail !== null && ok + fail > 0) {
    const pct = (ok / (ok + fail)) * 100;
    const label = pct === 100 ? '100%' : pct >= 99.5 ? '99.9%' : `${num(Math.round(pct * 10) / 10)}%`;
    const tone = pct >= 95 ? 'teal' : pct >= 80 ? 'amber' : 'rose';
    return el('span', {
      class: `card-rate ${tone} number`,
      'data-stat': 'ok-rate',
      title: L(`Success rate: ${num(ok)}/${num(ok + fail)}`, `成功率：${num(ok)}/${num(ok + fail)}`, `成功率：${num(ok)}/${num(ok + fail)}`),
    }, `${label} OK`);
  }
  if (accountNeedsSignIn(a)) return el('span', { class: 'card-rate rose' }, L('Sign-in', '需登入', '需登录'));
  if (!a.enabled) return el('span', { class: 'card-rate muted' }, t('disabled'));
  if (accountCoolingDown(a)) return el('span', { class: 'card-rate amber' }, L('Cooldown', '冷卻中', '冷却中'));
  if (a.routingAllowed === false) return el('span', { class: 'card-rate muted' }, L('Excluded', '已排除', '已排除'));
  return el('span', { class: 'card-rate teal' }, L('Ready', '就緒', '就绪'));
}

function accountCardModelsRow(a) {
  return el('div', { class: 'card-models-row', 'data-card-models': a.id },
    hooks.accountModelChips?.(a),
    accountCardReadiness(a));
}

function accountCardFooter(a) {
  const ok = accountOkCount(a);
  const fail = finite(a.failures) ? Math.max(0, a.failures) : null;
  const inFlight = finite(a.inFlight) ? Math.max(0, a.inFlight) : 0;
  const bytes = accountOutputBytes(a);
  const trafficTitle = L(
    `Success: ${ok ?? '—'} · Failed: ${fail ?? '—'} · In flight: ${inFlight}/2${bytes > 0 ? ` · Output: ${formatBytes(bytes)}` : ''}`,
    `成功：${ok ?? '—'} · 失敗：${fail ?? '—'} · 執行中：${inFlight}/2${bytes > 0 ? ` · 輸出：${formatBytes(bytes)}` : ''}`,
    `成功：${ok ?? '—'} · 失败：${fail ?? '—'} · 执行中：${inFlight}/2${bytes > 0 ? ` · 输出：${formatBytes(bytes)}` : ''}`,
  );
  const traffic = el('div', { class: 'card-traffic number', title: trafficTitle },
    el('span', { class: 'stat-ok', 'data-stat': 'successes' }, el('span', { class: 'stat-glyph', 'aria-hidden': true }, '✓'), ok !== null ? num(ok) : '—'),
    el('span', { class: `stat-fail${fail > 0 ? ' has-failures' : ''}`, 'data-stat': 'failures' }, el('span', { class: 'stat-glyph', 'aria-hidden': true }, '✕'), fail !== null ? num(fail) : '—'),
    inFlight > 0 && el('span', { class: `stat-active${inFlight >= 2 ? ' saturated' : ''}`, 'data-stat': 'in-flight' }, `⚡ ${num(inFlight)}/2`),
    bytes > 0 && el('span', { class: 'stat-bytes mono', 'data-stat': 'output-bytes' }, formatBytes(bytes)));

  const alerts = [];
  if (accountNeedsSignIn(a)) {
    alerts.push(btn(L('Sign in again', '重新登入', '重新登录'), hooks.addAccount, {
      class: 'compact reconnect-btn card-alert-btn',
      'data-action': 'reconnect-account',
      'data-id': a.id,
      disabled: Boolean(OAuth.attempt),
      'aria-label': `${L('Sign in again', '重新登入', '重新登录')} ${accountDisplayName(a)}`,
    }));
  } else {
    if (a.terms?.status === 'error') {
      alerts.push(el('span', { class: 'card-alert rose', 'data-alert': 'terms-error', title: L('Terms acceptance failed; open details to retry.', '條款接受失敗，開啟詳情重試。', '条款接受失败，打开详情重试。') }, L('ToS err', '條款失敗', '条款失败')));
    }
    if (accountCoolingDown(a)) {
      const cd = compactResetLabel(a.cooldownUntil) || L('cool', '冷卻', '冷却');
      alerts.push(el('span', { class: 'card-alert amber', 'data-alert': 'cooldown', title: L('Account cooling down until ', '帳戶冷卻至 ', '账户冷却至 ') + date(a.cooldownUntil) }, `⏸ ${cd}`));
    }
    const h = historyChecks.get(a.id);
    if (h?.enabled === false) {
      alerts.push(btn(L('⚠ History OFF', '⚠ 記錄關閉', '⚠ 历史关闭'), () => confirmHistoryChange(a, true), {
        class: 'card-alert-chip amber history-chip',
        'data-history-state': 'off',
        'data-action': 'row-history',
        'data-id': a.id,
        disabled: Boolean(DEMO || S.actionBusy || h.pending || accountBusy()),
        title: L('Gemini History is OFF (restricted to Auto). Click to turn ON.', 'Gemini 記錄已關閉（僅限 Auto），點擊開啟。', 'Gemini 历史已关闭（仅限 Auto），点击开启。'),
      }));
    }
    const m = memoryChecks.get(a.id);
    if (m?.enabled === true) {
      alerts.push(btn(L('⚠ Memory ON', '⚠ 記憶開啟', '⚠ 记忆开启'), () => confirmMemoryChange(a, false), {
        class: 'card-alert-chip amber memory-chip',
        'data-memory-state': 'on',
        'data-action': 'row-memory',
        'data-id': a.id,
        disabled: Boolean(DEMO || S.actionBusy || m.pending || accountBusy()),
        title: L('Gemini Memory is ON. Click to turn OFF.', 'Gemini 記憶已開啟，點擊關閉。', 'Gemini 记忆已开启，点击关闭。'),
      }));
    }
    if (a.routingAllowed === false) {
      alerts.push(el('span', { class: 'card-alert muted', 'data-routing-excluded': '' }, L('Excluded', '已排除', '已排除')));
    }
    if (hooks.isQuotaRefreshError?.(a.id) || a.quota?.status === 'error') {
      alerts.push(el('span', { class: 'card-alert amber', 'data-alert': 'quota-error', title: L('Quota refresh failed; open details for last saved usage.', '配額更新失敗，開啟詳情檢視上次儲存資料。', '配额更新失败，打开详情查看上次保存数据。') }, L('Quota err', '配額錯誤', '配额错误')));
    }
  }

  const visibleAlerts = alerts.length > 2
    ? [...alerts.slice(0, 2), el('span', { class: 'card-alert muted', title: L('Open details to see all alerts.', '開啟詳情檢視全部提醒。', '打开详情查看全部提醒。') }, `+${alerts.length - 2}`)]
    : alerts;
  const right = visibleAlerts.length > 0
    ? el('div', { class: 'card-alerts' }, visibleAlerts)
    : el('span', { class: 'card-recency', title: a.lastUsedAt ? date(a.lastUsedAt) : '' }, a.lastUsedAt ? relativeTime(a.lastUsedAt) : L('Idle', '閒置', '空闲'));

  return el('div', { class: 'card-foot', 'data-card-foot': a.id }, traffic, right);
}

function accountCard(a, i) {
  const { tone, attention } = accountCardState(a);
  const displayName = accountDisplayName(a);
  return el('article', {
    class: `account-card panel daily-account${S.selectedAccountId === a.id ? ' is-selected' : ''}`,
    id: `account-card-${a.id}`,
    tabindex: '-1',
    'data-account-card': a.id,
    ...(!a.enabled ? { 'data-disabled': 'true' } : {}),
    ...(attention ? { 'data-attention': attention } : {}),
    style: `--account-stagger:${Math.min(i, 5) * 20}ms`,
    'aria-label': displayName,
  },
    el('div', { class: 'card-head' },
      el('div', { class: 'card-identity' },
        el('span', { class: 'account-dot', 'data-account-dot': a.id, 'data-tone': tone, 'aria-hidden': true }),
        el('h2', {}, el('button', { type: 'button', class: 'identity-title-btn', 'data-action': 'open-drawer-title', 'data-id': a.id, 'aria-haspopup': 'dialog', 'aria-controls': 'account-drawer', title: displayName, onClick: () => hooks.openAccountDrawer?.(a.id) }, displayName)),
        accountStatusStrip(a)),
      el('div', { class: 'card-controls' },
        btn(t(a.enabled ? 'disable' : 'enable'), () => hooks.toggleAccount?.(a), {
          class: 'enabled-switch',
          role: 'switch',
          'aria-checked': String(a.enabled),
          'data-action': 'toggle-account',
          'data-id': a.id,
          'aria-label': `${t(a.enabled ? 'disable' : 'enable')} ${displayName}`,
        }),
        btn(el('span', { class: 'drawer-trigger-arrow', 'aria-hidden': 'true' }, '›'), () => hooks.openAccountDrawer?.(a.id), {
          class: 'account-drawer-trigger compact',
          'data-action': 'open-drawer',
          'data-id': a.id,
          'aria-haspopup': 'dialog',
          'aria-controls': 'account-drawer',
          'aria-expanded': String(S.selectedAccountId === a.id),
          'aria-label': L('More / details for ', '更多／詳細資料：', '更多／详情：') + displayName,
          title: L('More / details', '更多／詳細資料', '更多／详情'),
        }))),
    dailyQuota(a),
    accountCardModelsRow(a),
    accountCardFooter(a));
}

function syncAccountCardVisuals(a) {
  const card = document.querySelector(`[data-account-card="${CSS.escape(a.id)}"]`);
  if (!card) return;
  const { tone, attention } = accountCardState(a);
  if (!a.enabled) card.setAttribute('data-disabled', 'true');
  else card.removeAttribute('data-disabled');
  if (attention) card.setAttribute('data-attention', attention);
  else card.removeAttribute('data-attention');
  const dot = card.querySelector(`[data-account-dot="${CSS.escape(a.id)}"]`);
  if (dot) dot.setAttribute('data-tone', tone);
  const models = card.querySelector(`[data-card-models="${CSS.escape(a.id)}"]`);
  if (models) models.replaceWith(accountCardModelsRow(a));
  const foot = card.querySelector(`[data-card-foot="${CSS.escape(a.id)}"]`);
  if (foot) foot.replaceWith(accountCardFooter(a));
}

export {
  quotaRowIdentity,
  compactResetLabel,
  dailyQuota,
  accountOkCount,
  accountCardState,
  accountCardFooter,
  accountCard,
  syncAccountCardVisuals,
};
