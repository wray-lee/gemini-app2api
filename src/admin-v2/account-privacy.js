'use strict';

import { L, t } from './i18n.js';
import {
  $,
  DEMO,
  S,
  el,
  btn,
  badge,
  notice,
  num,
  date,
  versionTag,
  toast,
  captureFocus,
  ensureVisibleInDrawer,
  restoreFocus,
  restoreDisplacedAccountFocus,
  keepDrawerFocus,
  accountDisplayName,
  accountPriorityValue,
  quotaRefreshBlockReason,
  safeError,
  api,
  confirmDialog,
  hooks,
} from './state.js';

const historyChecks = new Map();
const memoryChecks = new Map();
const watermarkChecks = new Map();
const conversationStates = new Map();

async function requestConversationCount(id) {
  if (!S.authenticated) return;
  const prev = conversationStates.get(id) || {};
  if (prev.checking || prev.clearing) return;
  const epoch = S.epoch;
  conversationStates.set(id, { ...prev, checking: true, error: '' });
  if (S.selectedAccountId === id) hooks.renderAccountDrawer();
  try {
    const res = await api('/accounts/' + encodeURIComponent(id) + '/conversations/count', { method: 'POST', data: {} });
    if (epoch !== S.epoch || !S.authenticated) return;
    conversationStates.set(id, {
      ...conversationStates.get(id),
      checking: false,
      count: Number(res?.count ?? 0),
      countTruncated: Boolean(res?.truncated),
      countOk: res?.ok !== false,
      countCode: res?.code || null,
      error: res?.ok === false && res?.code ? safeError({ code: res.code }) : '',
    });
  } catch (error) {
    if (epoch !== S.epoch || !S.authenticated) return;
    conversationStates.set(id, {
      ...conversationStates.get(id),
      checking: false,
      error: safeError(error),
    });
  } finally {
    if (epoch === S.epoch && S.authenticated && S.selectedAccountId === id) hooks.renderAccountDrawer();
  }
}

function confirmClearAllConversations(a) {
  const state = conversationStates.get(a.id) || {};
  if (state.checking || state.clearing) return;
  const title = L(
    'Permanently delete ALL Gemini conversations?',
    '永久刪除此 Google 帳戶的所有 Gemini 對話？',
    '永久删除此 Google 账户的所有 Gemini 对话？',
  );
  const description = L(
    'DANGER: This permanently deletes ALL Gemini conversations stored on this Google account — including Gemini web, mobile app, and API conversations (not just gateway chats). This is irreversible and cannot be undone. In-memory prefix cache handles for this account will also be evicted.',
    '危險警告：此操作會永久刪除此 Google 帳戶內的所有 Gemini 對話——包含 Gemini 網頁版、手機 App 與 API 對話（並非只刪除閘道對話），且無法復原。本機記憶體中的此帳戶前綴重用游標也會一併清除。',
    '危险警告：此操作会永久删除此 Google 账户中的所有 Gemini 对话——包括 Gemini 网页版、手机 App 与 API 对话（并非仅删除网关对话），且无法恢复。本地内存中的此账户前缀复用游标也会一并清除。',
  );
  const countHint = typeof state.count === 'number'
    ? L(` · last count: ${num(state.count)}${state.countTruncated ? '+' : ''}`, ` · 上次查詢：${num(state.count)}${state.countTruncated ? '+' : ''} 筆`, ` · 上次查询：${num(state.count)}${state.countTruncated ? '+' : ''} 条`)
    : '';
  const context = `${accountDisplayName(a)} · ${a.id}${countHint}`;
  confirmDialog(title, description, context, async () => {
    const epoch = S.epoch;
    conversationStates.set(a.id, { ...(conversationStates.get(a.id) || {}), clearing: true, error: '' });
    if (S.selectedAccountId === a.id) hooks.renderAccountDrawer();
    try {
      const res = await api('/accounts/' + encodeURIComponent(a.id) + '/conversations/clear-all', {
        method: 'POST',
        data: { confirmed: true },
      });
      if (epoch !== S.epoch || !S.authenticated) return false;
      conversationStates.set(a.id, {
        ...(conversationStates.get(a.id) || {}),
        clearing: false,
        count: Number.isFinite(res?.remaining) ? res.remaining : undefined,
        countTruncated: Boolean(res?.truncated),
        countOk: res?.ok !== false,
        countCode: res?.code || null,
        clearResult: res,
        error: '',
      });
      if (S.prefixCache?.accounts) {
        S.prefixCache.accounts = S.prefixCache.accounts.map(row =>
          row.accountId === a.id ? { ...row, entries: 0, available: 0, leased: 0 } : row);
      }
      const msg = L(
        `Deleted ${num(res?.deleted ?? 0)} conversation(s); ${num(res?.remaining ?? 0)} remaining.`,
        `已刪除 ${num(res?.deleted ?? 0)} 筆對話；剩餘 ${num(res?.remaining ?? 0)} 筆。`,
        `已删除 ${num(res?.deleted ?? 0)} 条对话；剩余 ${num(res?.remaining ?? 0)} 条。`,
      );
      toast(DEMO ? `${t('demo')} · ${msg}` : msg);
    } catch (error) {
      if (epoch === S.epoch && S.authenticated) {
        conversationStates.set(a.id, {
          ...(conversationStates.get(a.id) || {}),
          clearing: false,
          error: safeError(error),
        });
      }
      throw error;
    } finally {
      if (epoch === S.epoch && S.authenticated && S.selectedAccountId === a.id) hooks.renderAccountDrawer();
    }
  }, L('Permanently delete ALL', '永久刪除全部', '永久删除全部'), true);
}

function accountConversationsDangerView(a) {
  const blocked = quotaRefreshBlockReason(a);
  const state = conversationStates.get(a.id) || {};
  const busy = Boolean(state.checking || state.clearing);
  const r = state.clearResult;
  return el('section', { class: 'drawer-section', 'data-conversations-danger': a.id },
    el('h3', { class: 'drawer-section-title danger' }, L('Clear ALL Gemini Conversations', '清除所有 Gemini 對話', '清除所有 Gemini 对话')),
    el('p', { class: 'help' }, L(
      'Permanent Google account action — separate from the RAM-only Prefix Cache. Deletes ALL saved Gemini conversations (web, mobile app, and API) on this Google account.',
      '永久性 Google 帳戶操作——與僅清除記憶體的前綴重用游標不同，此操作會刪除該 Google 帳戶上所有已儲存的 Gemini 對話（包含網頁版、手機 App 與 API）。',
      '永久性 Google 账户操作——与仅清除内存的前缀复用游标不同，此操作会删除该 Google 账户上所有已保存的 Gemini 对话（包括网页版、手机 App 与 API）。',
    )),
    el('div', { class: 'actions' },
      btn(
        state.checking ? L('Checking…', '查詢中…', '查询中…') : L('Check count', '查詢數量', '查询数量'),
        () => requestConversationCount(a.id),
        { id: 'drawer-check-conv-count', class: 'compact quiet', 'data-action': 'check-conv-count', 'data-id': a.id, disabled: Boolean(blocked || busy) },
      ),
      btn(
        state.clearing ? L('Clearing…', '清除中…', '清除中…') : L('Clear ALL conversations', '清除全部對話', '清除全部对话'),
        () => confirmClearAllConversations(a),
        { id: 'drawer-clear-all-convs', class: 'compact danger', 'data-action': 'clear-all-convs', 'data-id': a.id, disabled: Boolean(blocked || busy) },
      ),
    ),
    blocked && el('p', { class: 'help', role: 'status' }, blocked),
    !blocked && state.error && notice(state.error, 'rose', { role: 'alert' }),
    !blocked && !state.error && typeof state.count === 'number' && !r && el('p', { class: 'help mono', id: 'drawer-conv-count-result', role: 'status' }, L(
      `Count: ${num(state.count)}${state.countTruncated ? ' (truncated at scan limit)' : ''}`,
      `對話數量：${num(state.count)}${state.countTruncated ? '（已達掃描上限）' : ''}`,
      `对话数量：${num(state.count)}${state.countTruncated ? '（已达扫描上限）' : ''}`,
    )),
    !blocked && r && notice(
      L(
        `Deleted: ${num(r.deleted ?? 0)} · Failed: ${num(r.failed ?? 0)} · Remaining: ${num(r.remaining ?? 0)} · Verified: ${r.verified ? 'Yes' : 'No'}${r.skippedActive ? ` · Skipped active: ${num(r.skippedActive)}` : ''}${r.truncated ? ' (truncated)' : ''}${r.code ? ` · ${r.code}` : ''}`,
        `已刪除：${num(r.deleted ?? 0)} · 失敗：${num(r.failed ?? 0)} · 剩餘：${num(r.remaining ?? 0)} · 已驗證：${r.verified ? '是' : '否'}${r.skippedActive ? ` · 略過進行中：${num(r.skippedActive)}` : ''}${r.truncated ? '（已截斷）' : ''}${r.code ? ` · ${r.code}` : ''}`,
        `已删除：${num(r.deleted ?? 0)} · 失败：${num(r.failed ?? 0)} · 剩余：${num(r.remaining ?? 0)} · 已验证：${r.verified ? '是' : '否'}${r.skippedActive ? ` · 跳过进行中：${num(r.skippedActive)}` : ''}${r.truncated ? '（已截断）' : ''}${r.code ? ` · ${r.code}` : ''}`,
      ),
      r.ok ? 'teal' : 'rose',
      { id: 'drawer-conv-clear-result', role: 'status' },
    ),
  );
}

function accountPrivacyView(a) {
  const blocked = quotaRefreshBlockReason(a), check = historyChecks.get(a.id);
  const enabled = blocked ? null : check?.enabled;
  const label = check?.pending ? L('Checking…', '查詢中…', '查询中…')
    : !check || blocked ? L('Not checked', '尚未查詢', '尚未查询')
    : check?.unconfirmed ? L('Not verified', '未能確認', '未能确认')
    : enabled == null ? t('unknown') : enabled ? L('On', '已開啟', '已开启') : L('Off', '已關閉', '已关闭');
  const badgeTone = enabled === false || check?.unconfirmed ? 'amber' : enabled === true ? 'teal' : '';
  const hint = check?.throttled ? L('Wait 30 seconds between checks.', '每隔 30 秒可查詢一次。', '每隔 30 秒可查询一次。')
    : check?.unconfirmed ? L('History change could not be verified — check again before relying on it.', '對話記錄變更未能確認，請重新查詢核實。', '历史记录变更未能确认，请重新查询核实。')
    : check?.failed ? L('Could not check this setting.', '暫時無法取得設定。', '暂时无法获取设置。')
    : check?.checkedAt && enabled == null ? L('Google did not report this setting.', 'Google 沒有提供這項設定的狀態。', 'Google 未提供这项设置的状态。')
    : enabled === false ? L('Gemini History is off. Google forces Auto model selection for this account, so explicit models (Neon, Helium, Carbon) and YouTube summary will fail until turned on.', '此帳戶的 Gemini 對話記錄已關閉。Google 會強制改用 Auto 模型，明確指定模型（Neon、Helium、Carbon）與 YouTube 摘要將失敗，需先開啟記錄。', '此账户的 Gemini 对话历史记录已关闭。Google 会强制使用 Auto 模型，明确指定模型（Neon、Helium、Carbon）与 YouTube 摘要将失败，需先开启记录。')
    : L('Explicit models (Neon, Helium, Carbon), Veo video, and YouTube require Gemini History on and run as normal Gemini chats (Veo and YouTube run best-effort cleanup) — use a dedicated Google account. Auto, Search, Image, and Music use temporary chat. Model Training (Chat content & Audio/Live) is not exposed over mobile OAuth — manage it directly on Google Gemini Activity.', '明確指定模型（Neon、Helium、Carbon）、Veo 影片與 YouTube 需開啟 Gemini 對話記錄並以一般對話執行（Veo 與 YouTube 會自動嘗試清理），建議使用專用 Google 帳戶；Auto、搜尋、圖片與音樂使用臨時對話。模型訓練（文字與語音／Live）未經 mobile OAuth 開放，請直接到 Google Gemini 活動關閉。', '明确指定模型（Neon、Helium、Carbon）、Veo 视频与 YouTube 需开启 Gemini 对话历史记录并以普通对话运行（Veo 与 YouTube 会自动尝试清理），建议使用专用 Google 账户；Auto、搜索、图片与音乐使用临时对话。模型训练（文字与语音／Live）未通过 mobile OAuth 开放，请直接前往 Google Gemini 活动关闭。');

  const mCheck = memoryChecks.get(a.id);
  const mEnabled = blocked ? null : mCheck?.enabled;
  const mLabel = mCheck?.pending ? L('Checking…', '查詢中…', '查询中…')
    : !mCheck || blocked ? L('Not checked', '尚未查詢', '尚未查询')
    : mCheck?.unconfirmed ? L('Not verified', '未能確認', '未能确认')
    : mEnabled == null ? t('unknown') : mEnabled ? L('On', '已開啟', '已开启') : L('Off', '已關閉', '已关闭');
  const mTone = mEnabled === true || mCheck?.unconfirmed ? 'amber' : mEnabled === false ? 'teal' : '';
  const mHint = mCheck?.throttled ? L('Wait 30 seconds between checks.', '每隔 30 秒可查詢一次。', '每隔 30 秒可查询一次。')
    : mCheck?.unconfirmed ? L('Memory change could not be verified — check again before relying on it.', '記憶設定變更未能確認，請重新查詢核實。', '记忆设置变更未能确认，请重新查询核实。')
    : mCheck?.failed ? L('Could not check this setting.', '暫時無法取得設定。', '暂时无法获取设置。')
    : mCheck?.checkedAt && mEnabled == null ? L('Google did not report this setting.', 'Google 沒有提供這項設定的狀態。', 'Google 未提供这项设置的状态。')
    : mEnabled === true ? L('Strongly recommended to turn off: leaving Gemini Memory (Personal Intelligence) on lets API prompts and coding chats contaminate all conversations on this Google account.', '強烈建議關閉：開啟 Gemini 記憶（個人化智能）會讓 API 與程式開發對話滲入帳戶記憶，污染此 Google 帳戶上的所有對話。', '强烈建议关闭：开启 Gemini 记忆（个性化智能）会让 API 与编程对话渗入账号记忆，污染此 Google 账号上的所有对话。')
    : L('Controls Gemini App Settings → Personal Intelligence → Memory (enable_personal_context_gemini). Turning off keeps API chats from contaminating other conversations without deleting existing chats.', '對應 Gemini App「設定 → 個人化智能 → 記憶」（enable_personal_context_gemini）。關閉可防止 API 對話污染其他對話，且不會刪除現有對話記錄。', '对应 Gemini App「设置 → 个性化智能 → 记忆」（enable_personal_context_gemini）。关闭可防止 API 对话污染其他对话，且不会删除现有对话记录。');

  const wCheck = watermarkChecks.get(a.id);
  const wEnabled = blocked ? null : wCheck?.enabled;
  const wCheckedUnset = Boolean(!blocked && wCheck?.checkedAt && !wCheck?.failed && !wCheck?.unconfirmed && wEnabled == null);
  const wLabel = wCheck?.pending ? L('Checking…', '查詢中…', '查询中…')
    : !wCheck || blocked ? L('Not checked', '尚未查詢', '尚未查询')
    : wCheck?.unconfirmed ? L('Not verified', '未能確認', '未能确认')
    : wEnabled === true ? L('On', '已開啟', '已开启')
    : wEnabled === false ? L('Off', '已關閉', '已关闭')
    : wCheckedUnset ? L('Default (unset)', '預設（未設定）', '默认（未设置）') : t('unknown');
  const wTone = wEnabled === true || wCheck?.unconfirmed ? 'amber' : wEnabled === false ? 'teal' : '';
  const wHint = wCheck?.throttled ? L('Wait 30 seconds between checks.', '每隔 30 秒可查詢一次。', '每隔 30 秒可查询一次。')
    : wCheck?.unconfirmed ? L('Watermark change could not be verified — check again before relying on it (regional restrictions may apply).', '浮水印設定變更未能確認，請重新查詢核實（部分地區法規可能限制切換）。', '水印设置变更未能确认，请重新查询核实（部分地区法规可能限制切换）。')
    : wCheck?.failed ? L('Could not check this setting.', '暫時無法取得設定。', '暂时无法获取设置。')
    : wCheckedUnset ? L('No explicit override stored on Google (effective default varies by plan and region). Click below to explicitly lock it off.', 'Google 尚未儲存此帳戶的明確設定（實際預設視方案與地區而異），可按下方明確鎖定為關閉。', 'Google 尚未保存此账号的明确设置（实际默认视方案与地区而异），可点击下方明确锁定为关闭。')
    : L('Controls Gemini Settings → Media Watermark (enable_visible_watermark) for the visible corner logo on generated images, videos, and music. Invisible SynthID / C2PA watermarks cannot be disabled.', '對應 Gemini「設定 → 媒體浮水印」（enable_visible_watermark），僅控制生成圖片、影片與音樂右下角可見標誌；隱形 SynthID／C2PA 浮水印無法關閉。', '对应 Gemini「设置 → 媒体水印」（enable_visible_watermark），仅控制生成图片、视频与音乐右下角可见标志；隐形 SynthID／C2PA 水印无法关闭。');
  const wCanToggle = !blocked && (typeof wEnabled === 'boolean' || wCheckedUnset);

  return el('div', { class: 'privacy-stack' },
    el('section', { class: 'account-subscription', 'data-history': a.id },
      el('div', { class: 'subscription-summary' }, el('strong', {}, L('Gemini chat history', 'Gemini 對話記錄', 'Gemini 对话历史记录')), badge(label, badgeTone, false, { 'data-history-status': '' }),
        btn(L('Check history setting', '查看記錄設定', '查看历史记录设置'), () => requestHistory(a.id), { class: 'compact quiet', 'data-action': 'check-history', 'data-id': a.id, disabled: Boolean(blocked || check?.pending || accountBusy()) }),
        !blocked && typeof enabled === 'boolean' && btn(enabled ? L('Turn off History', '關閉記錄', '关闭记录') : L('Turn on History', '開啟記錄', '开启记录'), () => confirmHistoryChange(a, !enabled), { class: enabled ? 'compact quiet' : 'compact primary', 'data-action': 'toggle-history', 'data-id': a.id, disabled: Boolean(check?.pending || accountBusy() || DEMO) })),
      el('div', { class: 'subscription-meta help', role: 'status' }, blocked || hint,
        el('a', { href: 'https://myactivity.google.com/product/gemini', target: '_blank', rel: 'noopener noreferrer' }, L('Manage History & Model Training on Google', '到 Google 管理記錄與模型訓練', '前往 Google 管理历史与模型训练')),
        !blocked && check?.checkedAt && el('time', { datetime: check.checkedAt }, L('Last checked ', '上次查詢：', '上次查询：') + date(check.checkedAt)))),
    el('section', { class: 'account-subscription', 'data-memory': a.id },
      el('div', { class: 'subscription-summary' }, el('strong', {}, L('Gemini Memory (Personal Intelligence)', 'Gemini 記憶（個人化智能）', 'Gemini 记忆（个性化智能）')), badge(mLabel, mTone, false, { 'data-memory-status': '' }),
        btn(L('Check memory', '查看記憶設定', '查看记忆设置'), () => requestMemory(a.id), { class: 'compact quiet', 'data-action': 'check-memory', 'data-id': a.id, disabled: Boolean(blocked || mCheck?.pending || accountBusy()) }),
        !blocked && typeof mEnabled === 'boolean' && btn(mEnabled ? L('Turn off Memory', '關閉記憶', '关闭记忆') : L('Turn on Memory', '開啟記憶', '开启记忆'), () => confirmMemoryChange(a, !mEnabled), { class: mEnabled ? 'compact primary' : 'compact quiet', 'data-action': 'toggle-memory', 'data-id': a.id, disabled: Boolean(mCheck?.pending || accountBusy() || DEMO) })),
      el('div', { class: 'subscription-meta help', role: 'status' }, blocked || mHint,
        !blocked && mCheck?.checkedAt && el('time', { datetime: mCheck.checkedAt }, L('Last checked ', '上次查詢：', '上次查询：') + date(mCheck.checkedAt)))),
    el('section', { class: 'account-subscription', 'data-watermark': a.id },
      el('div', { class: 'subscription-summary' }, el('strong', {}, L('Media Watermark (visible logo)', '媒體浮水印（可見標誌）', '媒体水印（可见标志）')), badge(wLabel, wTone, false, { 'data-watermark-status': '' }),
        btn(L('Check watermark', '查看浮水印設定', '查看水印设置'), () => requestWatermark(a.id), { class: 'compact quiet', 'data-action': 'check-watermark', 'data-id': a.id, disabled: Boolean(blocked || wCheck?.pending || accountBusy()) }),
        wCanToggle && btn(wEnabled === false ? L('Turn on Watermark', '開啟浮水印', '开启水印') : L('Turn off Watermark', '關閉浮水印', '关闭水印'), () => confirmWatermarkChange(a, wEnabled === false), { class: wEnabled === true ? 'compact primary' : 'compact quiet', 'data-action': 'toggle-watermark', 'data-id': a.id, disabled: Boolean(wCheck?.pending || accountBusy() || DEMO) })),
      el('div', { class: 'subscription-meta help', role: 'status' }, blocked || wHint,
        el('a', { href: 'https://gemini.google.com/', target: '_blank', rel: 'noopener noreferrer' }, L('Manage on Gemini', '到 Gemini 設定', '前往 Gemini 设置')),
        !blocked && wCheck?.checkedAt && el('time', { datetime: wCheck.checkedAt }, L('Last checked ', '上次查詢：', '上次查询：') + date(wCheck.checkedAt)))));
}

function confirmHistoryChange(a, enabled) {
  const title = enabled ? L('Turn on Gemini History?', '開啟 Gemini 對話記錄？', '开启 Gemini 对话历史记录？') : L('Turn off Gemini History?', '關閉 Gemini 對話記錄？', '关闭 Gemini 对话历史记录？');
  const description = enabled
    ? L('Required for explicit models (Neon, Helium, Carbon) and YouTube summary. Google will save non-temporary Gemini chats in this Google account’s History (you can configure auto-delete expiry in Google Gemini Activity). Verified by reading back.', '開啟後明確指定模型（Neon、Helium、Carbon）與 YouTube 摘要將恢復可用；Google 會於此帳戶的 Gemini 歷史紀錄中保存非臨時對話（您可到 Google Gemini 活動設定自動刪除期限）。變更後會讀回驗證。', '开启后明确指定模型（Neon、Helium、Carbon）与 YouTube 摘要将恢复可用；Google 会在此账户的 Gemini 历史记录中保存非临时对话（您可前往 Google Gemini 活动设置自动删除期限）。变更后会读回验证。')
    : L('Warning: turning Gemini History off makes Google force Auto model selection, so explicit models (Neon, Helium, Carbon), Veo video, and YouTube summary will fail on this account until turned back on. Auto, Search, Image, and Music still work. Verified by reading back.', '警告：關閉 Gemini 對話記錄後，Google 會強制改用 Auto 模型，此帳戶的明確指定模型（Neon、Helium、Carbon）、Veo 影片與 YouTube 摘要將無法使用（Auto、搜尋、生圖與音樂仍可正常運作）。變更後會讀回驗證。', '警告：关闭 Gemini 对话历史记录后，Google 会强制使用 Auto 模型，此账户的明确指定模型（Neon、Helium、Carbon）、Veo 视频与 YouTube 摘要将无法使用（Auto、搜索、生图与音乐仍可正常工作）。变更后会读回验证。');
  confirmDialog(title, description, accountDisplayName(a) + ' · ' + a.id, async () => { await requestHistory(a.id, enabled); }, enabled ? L('Turn on History', '開啟記錄', '开启记录') : L('Turn off History', '關閉記錄', '关闭记录'), true);
}

function confirmMemoryChange(a, enabled) {
  const title = enabled ? L('Turn on Gemini Memory?', '開啟 Gemini 記憶？', '开启 Gemini 记忆？') : L('Turn off Gemini Memory?', '關閉 Gemini 記憶？', '关闭 Gemini 记忆？');
  const description = enabled
    ? L('Turning on Gemini Memory (Personal Intelligence) lets Gemini learn from API and coding conversations on this Google account, which can contaminate all other chats.', '開啟 Gemini 記憶（個人化智能）會讓 Gemini 從此 Google 帳戶上的 API 與程式對話學習，可能污染所有其他對話。', '开启 Gemini 记忆（个性化智能）会让 Gemini 从此 Google 账号上的 API 与编程对话学习，可能污染所有其他对话。')
    : L('Recommended for API accounts: turns off Settings → Personal Intelligence → Memory (enable_personal_context_gemini) for this Google account and verifies the change by reading back. Existing chats are not deleted.', 'API 帳戶強烈建議關閉：將停用此 Google 帳戶的「設定 → 個人化智能 → 記憶」（enable_personal_context_gemini）並讀回確認，不會刪除現有對話。', 'API 账号强烈建议关闭：将停用此 Google 账号的「设置 → 个性化智能 → 记忆」（enable_personal_context_gemini）并读回确认，不会删除现有对话。');
  confirmDialog(title, description, accountDisplayName(a) + ' · ' + a.id, async () => { await requestMemory(a.id, enabled); }, enabled ? L('Turn on Memory', '開啟記憶', '开启记忆') : L('Turn off Memory', '關閉記憶', '关闭记忆'), true);
}

function confirmWatermarkChange(a, enabled) {
  const title = enabled ? L('Turn on Media Watermark?', '開啟媒體浮水印？', '开启媒体水印？') : L('Turn off Media Watermark?', '關閉媒體浮水印？', '关闭媒体水印？');
  const description = enabled
    ? L('Enables the visible corner sparkle watermark (Settings → Media Watermark / enable_visible_watermark) on generated images, videos, and music for this Google account and verifies by reading back.', '將為此 Google 帳戶開啟生成圖片、影片與音樂的可見角落浮水印（設定 → 媒體浮水印／enable_visible_watermark）並讀回確認。', '将为此 Google 账号开启生成图片、视频与音乐的可见角落水印（设置 → 媒体水印／enable_visible_watermark）并读回确认。')
    : L('Turns off the visible corner sparkle watermark (Settings → Media Watermark / enable_visible_watermark) on generated media for this Google account and verifies by reading back. Invisible SynthID / C2PA watermarks remain unaffected.', '將為此 Google 帳戶關閉生成媒體的可見角落浮水印（設定 → 媒體浮水印／enable_visible_watermark）並讀回確認；隱形 SynthID／C2PA 浮水印不受影響。', '将为此 Google 账号关闭生成媒体的可见角落水印（设置 → 媒体水印／enable_visible_watermark）并读回确认；隐形 SynthID／C2PA 水印不受影响。');
  confirmDialog(title, description, accountDisplayName(a) + ' · ' + a.id, async () => { await requestWatermark(a.id, enabled); }, enabled ? L('Turn on Watermark', '開啟浮水印', '开启水印') : L('Turn off Watermark', '關閉浮水印', '关闭水印'), true);
}

// Only an authenticated, visible Accounts page schedules read-only status checks.
let statusScan = null, historyBatch = null, memoryBatch = null, watermarkBatch = null;
const statusChecked = new Map();
const canManageStatus = a => a.enabled && a.authenticationStatus === 'signed_in' && a.routingAllowed !== false;
const activeAccount = id => S.accounts?.find(a => a.id === id && canManageStatus(a));
const accountBusy = () => Boolean(statusScan || historyBatch?.busy || memoryBatch?.busy || watermarkBatch?.busy);

function historyGroups() {
  const eligible = (S.accounts || []).filter(canManageStatus);
  const on = eligible.filter(a => historyChecks.get(a.id)?.enabled === true);
  const offList = eligible.filter(a => historyChecks.get(a.id)?.enabled === false);
  return { on, off: offList.length, offList, total: eligible.length, unknown: eligible.length - offList.length - on.length };
}
function memoryGroups() {
  const eligible = (S.accounts || []).filter(canManageStatus);
  const on = eligible.filter(a => memoryChecks.get(a.id)?.enabled === true);
  const off = eligible.filter(a => memoryChecks.get(a.id)?.enabled === false).length;
  return { on, off, total: eligible.length, unknown: eligible.length - off - on.length };
}
function watermarkGroups() {
  const eligible = (S.accounts || []).filter(canManageStatus);
  const on = eligible.filter(a => watermarkChecks.get(a.id)?.enabled === true);
  const unset = eligible.filter(a => {
    const c = watermarkChecks.get(a.id);
    return Boolean(c?.checkedAt && !c.failed && !c.unconfirmed && c.enabled == null);
  });
  return { on, unset, turnOffTargets: [...on, ...unset], total: eligible.length };
}
function watermarkBreakdownText(onCount, unsetCount) {
  const parts = [];
  if (onCount > 0) parts.push(L(`${onCount} on`, `${onCount} 個已開啟`, `${onCount} 个已开启`));
  if (unsetCount > 0) parts.push(L(`${unsetCount} unset`, `${unsetCount} 個未設定`, `${unsetCount} 个未设置`));
  return parts.join(' · ');
}

function memoryPanel() {
  const { on, off, total, unknown } = memoryGroups();
  const wm = watermarkGroups();
  const wmBreakdown = watermarkBreakdownText(wm.on.length, wm.unset.length);
  const wmSuffix = wmBreakdown ? L(` · Watermark: ${wmBreakdown}`, ` · 浮水印：${wmBreakdown}`, ` · 水印：${wmBreakdown}`) : '';
  const risk = on.length > 0 ? 'on' : total > 0 && off === total ? 'clear' : 'unknown';
  const summary = memoryBatch?.busy
    ? L(`Turning off Memory… ${memoryBatch.done}/${memoryBatch.total}`, `正在關閉記憶… ${memoryBatch.done}/${memoryBatch.total}`, `正在关闭记忆… ${memoryBatch.done}/${memoryBatch.total}`)
    : watermarkBatch?.busy
      ? L(`Turning off Watermark… ${watermarkBatch.done}/${watermarkBatch.total}`, `正在關閉浮水印… ${watermarkBatch.done}/${watermarkBatch.total}`, `正在关闭水印… ${watermarkBatch.done}/${watermarkBatch.total}`)
      : memoryBatch?.summary
        ? memoryBatch.summary
        : watermarkBatch?.summary
          ? watermarkBatch.summary
          : statusScan
            ? L(`Checking account status… ${statusScan.total - statusScan.waiting.size}/${statusScan.total}`, `正在查詢帳戶狀態… ${statusScan.total - statusScan.waiting.size}/${statusScan.total}`, `正在查询账户状态… ${statusScan.total - statusScan.waiting.size}/${statusScan.total}`)
            : (on.length > 0
              ? L(`${on.length} account(s) have Memory ON · ${off} off · ${unknown} unchecked`, `${on.length} 個帳戶已開啟記憶 · ${off} 個已關閉 · ${unknown} 個未確認`, `${on.length} 个账号已开启记忆 · ${off} 个已关闭 · ${unknown} 个未确认`)
              : L(`${off} / ${total} accounts confirmed Memory OFF · ${unknown} unchecked`, `${off} / ${total} 個帳戶已確認關閉記憶 · ${unknown} 個未確認`, `${off} / ${total} 个账号已确认关闭记忆 · ${unknown} 个未确认`)) + wmSuffix;
  return el('section', { class: 'privacy-panel', id: 'memory-panel', 'data-memory-risk': risk, 'aria-label': L('Gemini Memory protection', 'Gemini 記憶防護', 'Gemini 记忆防护') },
    el('div', { class: 'privacy-copy' },
      el('div', { class: 'row' },
        el('strong', {}, on.length > 0
          ? L('Strongly recommended: turn off Gemini Memory across API accounts', '強烈建議：立即關閉 API 帳戶的 Gemini 記憶（個人化智能）', '强烈建议：立即关闭 API 账号的 Gemini 记忆（个性化智能）')
          : L('Gemini Memory (Personal Intelligence) guard', 'Gemini 記憶（個人化智能）防護', 'Gemini 记忆（个性化智能）防护')),
        on.length > 0
          ? badge(L(`${on.length} on`, `${on.length} 個開啟`, `${on.length} 个开启`), 'amber', true)
          : risk === 'clear'
            ? badge(L('All off', '已全部關閉', '已全部关闭'), 'teal', true)
            : badge(L('Unchecked', '待檢查', '待检查'), '', true)),
      el('p', { class: 'help' }, L('Explicit models require History on, so leaving Memory (enable_personal_context_gemini) on lets API prompts and code pollute all other conversations on the Google account. Turning Memory off does not delete existing chats or break explicit models.', '明確指定模型必須開啟對話記錄，若同時開啟「記憶（enable_personal_context_gemini）」，API 與程式碼對話會滲入帳戶記憶並污染所有其他對話。關閉記憶不會刪除舊對話，也不影響明確模型運作。', '明确指定模型必须开启历史记录，若同时开启「记忆（enable_personal_context_gemini）」，API 与代码对话会渗入账号记忆并污染所有其他对话。关闭记忆不会删除旧对话，也不影响明确模型运行。')),
      el('p', { class: 'privacy-progress', role: 'status', id: 'memory-progress' }, summary)),
    el('div', { class: 'privacy-actions' },
      btn(L('Check status', '檢查狀態', '检查状态'), () => scanAccountStatus('manual'), { id: 'refresh-account-status-panel', class: 'quiet', disabled: DEMO || accountBusy() || !total }),
      wm.turnOffTargets.length > 0 && btn(L('Lock Watermark off', '鎖定關閉浮水印', '锁定关闭水印') + ' (' + wm.turnOffTargets.length + ')', () => confirmWatermarkBatch(wm), { id: 'disable-all-watermark', class: 'quiet', disabled: DEMO || accountBusy(), title: wmBreakdown }),
      btn(L('Turn off Memory for all', '一鍵關閉全部記憶', '一键关闭全部记忆') + ' (' + on.length + ')', () => confirmMemoryBatch(on), { id: 'disable-all-memory', class: 'primary', disabled: DEMO || accountBusy() || !on.length })));
}

function confirmWatermarkBatch(wm) {
  const targets = wm?.turnOffTargets || [];
  if (!targets.length) return;
  const ids = targets.map(a => a.id);
  const breakdown = watermarkBreakdownText(wm.on.length, wm.unset.length);
  const names = targets.map(a => accountDisplayName(a)).join(', ');
  confirmDialog(
    L(`Lock Media Watermark off for ${ids.length} account(s)?`, `為這 ${ids.length} 個帳戶明確鎖定關閉媒體浮水印？`, `为这 ${ids.length} 个账号明确锁定关闭媒体水印？`),
    L('Writes Settings → Media Watermark = Off (enable_visible_watermark = false) for each selected account (including unset accounts whose default varies by plan/region) and verifies by reading back. Removes only the visible corner logo; invisible SynthID / C2PA watermarks remain unchanged.', '將為所選 Google 帳戶（含預設視方案／地區而異的未設定帳戶）明確寫入「設定 → 媒體浮水印 = 關閉」（enable_visible_watermark = false）並讀回確認；僅移除可見角落標誌，隱形 SynthID／C2PA 浮水印不受影響。', '将为所选 Google 账号（含默认视方案／地区而异的未设置账号）明确写入「设置 → 媒体水印 = 关闭」（enable_visible_watermark = false）并读回确认；仅移除可见角落标志，隐形 SynthID／C2PA 水印不受影响。'),
    `${breakdown} · ${names}`,
    () => runWatermarkBatchOff(ids),
    L(`Lock Watermark off (${ids.length})`, `鎖定關閉浮水印（${ids.length}）`, `锁定关闭水印（${ids.length}）`),
    true,
  );
}

async function runWatermarkBatchOff(ids) {
  if (DEMO || accountBusy() || !ids.length) return;
  const epoch = S.epoch;
  const job = { busy: true, done: 0, ok: 0, failed: 0, total: ids.length, summary: '' };
  watermarkBatch = job; memoryBatch = null; paintStatus();
  try {
    for (const id of ids) {
      if (S.epoch !== epoch || !S.authenticated || watermarkBatch !== job) break;
      const ok = await requestWatermark(id, false, true);
      job.done++;
      if (ok) job.ok++; else job.failed++;
      paintStatus(id);
    }
    job.summary = job.failed
      ? L(`Turned off Watermark for ${job.ok}/${job.total} accounts (${job.failed} failed — retry individually).`, `已關閉 ${job.ok}/${job.total} 個帳戶的浮水印（${job.failed} 個失敗，請個別重試）。`, `已关闭 ${job.ok}/${job.total} 个账号的水印（${job.failed} 个失败，请单独重试）。`)
      : L(`Verified Watermark OFF for ${job.ok}/${job.total} accounts.`, `已確認關閉 ${job.ok}/${job.total} 個帳戶的浮水印。`, `已确认关闭 ${job.ok}/${job.total} 个账号的水印。`);
    if (S.epoch === epoch && S.authenticated) toast(job.summary);
  } finally {
    job.busy = false;
    if (S.epoch === epoch && S.authenticated) paintStatus();
  }
}

function confirmMemoryBatch(targets) {
  if (!targets.length) return;
  const ids = targets.map(a => a.id);
  const names = targets.map(a => accountDisplayName(a)).join(', ');
  confirmDialog(
    L(`Turn off Gemini Memory for ${ids.length} account(s)?`, `關閉這 ${ids.length} 個帳戶的 Gemini 記憶？`, `关闭这 ${ids.length} 个账号的 Gemini 记忆？`),
    L('Disables Settings → Personal Intelligence → Memory (enable_personal_context_gemini) for each selected Google account and verifies by reading back. Existing chats are not deleted and explicit models continue working normally.', '將為所選 Google 帳戶逐一關閉「設定 → 個人化智能 → 記憶」（enable_personal_context_gemini）並讀回確認。不會刪除現有對話，明確模型亦可繼續正常使用。', '将为所选 Google 账号逐一关闭「设置 → 个性化智能 → 记忆」（enable_personal_context_gemini）并读回确认。不会删除现有对话，明确模型也可继续正常使用。'),
    names,
    () => runMemoryBatchOff(ids),
    L(`Turn off Memory (${ids.length})`, `關閉記憶（${ids.length}）`, `关闭记忆（${ids.length}）`),
    true,
  );
}

async function runMemoryBatchOff(ids) {
  if (DEMO || accountBusy() || !ids.length) return;
  const epoch = S.epoch;
  const job = { busy: true, done: 0, ok: 0, failed: 0, total: ids.length, summary: '' };
  memoryBatch = job; watermarkBatch = null; paintStatus();
  try {
    for (const id of ids) {
      if (S.epoch !== epoch || !S.authenticated || memoryBatch !== job) break;
      const ok = await requestMemory(id, false, true);
      job.done++;
      if (ok) job.ok++; else job.failed++;
      paintStatus(id);
    }
    job.summary = job.failed
      ? L(`Turned off Memory for ${job.ok}/${job.total} accounts (${job.failed} failed — retry individually).`, `已關閉 ${job.ok}/${job.total} 個帳戶的記憶（${job.failed} 個失敗，請個別重試）。`, `已关闭 ${job.ok}/${job.total} 个账号的记忆（${job.failed} 个失败，请单独重试）。`)
      : L(`Verified Memory OFF for ${job.ok}/${job.total} accounts.`, `已確認關閉 ${job.ok}/${job.total} 個帳戶的記憶。`, `已确认关闭 ${job.ok}/${job.total} 个账号的记忆。`);
    if (S.epoch === epoch && S.authenticated) toast(job.summary);
  } finally {
    job.busy = false;
    if (S.epoch === epoch && S.authenticated) paintStatus();
  }
}

function confirmHistoryBatchOn(targets) {
  if (!targets.length) return;
  const ids = targets.map(a => a.id);
  const names = targets.map(a => accountDisplayName(a)).join(', ');
  confirmDialog(
    L(`Turn on Gemini History for ${ids.length} account(s)?`, `為這 ${ids.length} 個帳戶開啟 Gemini 對話記錄？`, `为这 ${ids.length} 个账号开启 Gemini 对话历史记录？`),
    L('Enables Gemini Apps Activity / History (bard_activity_enabled) on each selected Google account and verifies by reading back so explicit models (Neon, Helium, Carbon) and YouTube summary work again. Non-temporary chats will be saved in each account’s Gemini History.', '將為所選 Google 帳戶逐一開啟 Gemini 對話記錄（bard_activity_enabled）並讀回確認，讓明確指定模型（Neon、Helium、Carbon）與 YouTube 摘要恢復正常運作；非臨時對話會保存在各帳戶的 Gemini 歷史紀錄中。', '将为所选 Google 账号逐一开启 Gemini 对话历史记录（bard_activity_enabled）并读回确认，让明确指定模型（Neon、Helium、Carbon）与 YouTube 摘要恢复正常运行；非临时对话会保存在各账号的 Gemini 历史记录中。'),
    names,
    () => runHistoryBatchOn(ids),
    L(`Turn on History (${ids.length})`, `開啟記錄（${ids.length}）`, `开启记录（${ids.length}）`),
    true,
  );
}

async function runHistoryBatchOn(ids) {
  if (DEMO || accountBusy() || !ids.length) return;
  const epoch = S.epoch;
  const job = { busy: true, done: 0, ok: 0, failed: 0, total: ids.length, summary: '' };
  historyBatch = job; paintStatus();
  try {
    for (const id of ids) {
      if (S.epoch !== epoch || !S.authenticated || historyBatch !== job) break;
      const ok = await requestHistory(id, true, true);
      job.done++;
      if (ok) job.ok++; else job.failed++;
      paintStatus(id);
    }
    job.summary = job.failed
      ? L(`Turned on History for ${job.ok}/${job.total} accounts (${job.failed} failed — retry individually).`, `已開啟 ${job.ok}/${job.total} 個帳戶的對話記錄（${job.failed} 個失敗，請個別重試）。`, `已开启 ${job.ok}/${job.total} 个账号的历史记录（${job.failed} 个失败，请单独重试）。`)
      : L(`Verified History ON for ${job.ok}/${job.total} accounts.`, `已確認開啟 ${job.ok}/${job.total} 個帳戶的對話記錄。`, `已确认开启 ${job.ok}/${job.total} 个账号的历史记录。`);
    if (S.epoch === epoch && S.authenticated) toast(job.summary);
  } finally {
    job.busy = false;
    if (S.epoch === epoch && S.authenticated) paintStatus();
  }
}

function historyPulse() {
  const { on, off, offList, total, unknown } = historyGroups();
  const sub = historyBatch?.busy
    ? L(`Turning on History… ${historyBatch.done}/${historyBatch.total}`, `正在開啟記錄… ${historyBatch.done}/${historyBatch.total}`, `正在开启记录… ${historyBatch.done}/${historyBatch.total}`)
    : historyBatch?.summary
      ? historyBatch.summary
      : statusScan
        ? L('Checking status… ', '正在查詢狀態… ', '正在查询状态… ') + (statusScan.total - statusScan.waiting.size) + '/' + statusScan.total
        : L(off + ' off (Auto only) · ' + unknown + ' unchecked', off + ' 個已關閉（僅 Auto）· ' + unknown + ' 個未確認', off + ' 个已关闭（仅 Auto）· ' + unknown + ' 个未确认');
  return el('article', { class: 'pulse-card', id: 'history-pulse' },
    el('div', { class: 'pulse-head' }, el('span', {}, L('CHAT HISTORY', '對話記錄', '对话历史记录')),
      off > 0 ? badge(L(off + ' off', off + ' 已關閉', off + ' 已关闭'), 'amber', true) : (versionTag() && badge(versionTag()))),
    el('div', { class: 'pulse-main' }, el('span', { class: 'pulse-value number' }, num(on.length), el('small', {}, ' / ' + num(total))),
      el('span', { class: 'pulse-sub' }, L('accounts with history on', '個帳戶已開啟記錄', '个账户已开启记录'))),
    el('div', { class: 'row' },
      el('div', { class: 'pulse-sub', id: 'history-progress', role: 'status' }, sub),
      off > 0 && btn(L('Turn on all', '一鍵全開', '一键全开') + ' (' + off + ')', () => confirmHistoryBatchOn(offList), { id: 'enable-all-history', class: 'compact primary', disabled: DEMO || accountBusy() }),
      btn(L('Refresh', '更新', '刷新'), () => scanAccountStatus('manual'), { id: 'refresh-account-status', class: 'compact quiet', disabled: DEMO || accountBusy() || !total })));
}

function accountStatusStrip(a) {
  const sub = a.subscription;
  const checkingPlan = Boolean(subscriptionPending.has(a.id) || statusScan?.waiting.has(a.id));
  const officialOk = sub?.source === 'official' && sub.status === 'ok';
  const shortPlan = officialOk ? compactSubscriptionLabel(sub) : (checkingPlan ? '…' : '?');
  const fullPlan = officialOk ? subscriptionLabel(sub) : (checkingPlan ? L('Checking plan…', '查詢訂閱中…', '查询订阅中…') : L('Plan unknown', '訂閱未確認', '订阅未确认'));
  const planKey = accountSubscriptionKey(a);
  const priority = accountPriorityValue(a);
  const priorityPill = priority !== 0
    ? el('span', {
      class: 'priority-pill number',
      'data-priority-pill': '',
      'data-priority-band': priority > 0 ? 'high' : 'low',
      title: priority > 0
        ? L(`Routing priority +${priority} (preferred over lower-priority accounts)`, `路由優先級 +${priority}（優先於較低優先級帳戶）`, `路由优先级 +${priority}（优先于较低优先级账户）`)
        : L(`Routing priority ${priority} (backup behind higher-priority accounts)`, `路由優先級 ${priority}（作為較高優先級帳戶的備用）`, `路由优先级 ${priority}（作为较高优先级账户的备用）`),
    }, priority > 0 ? `↑ +${priority}` : `↓ ${priority}`)
    : null;
  return el('span', { class: 'account-status-strip', 'data-status-strip': a.id },
    el('span', { class: 'plan-pill', 'data-plan-tier': planKey, title: fullPlan }, shortPlan),
    priorityPill);
}

function paintStatus(id) {
  if (S.route !== 'accounts' || !S.authenticated) return;
  const saved = captureFocus();
  $('memory-panel')?.replaceWith(memoryPanel());
  $('history-pulse')?.replaceWith(historyPulse());
  for (const a of S.accounts || []) {
    if (id && id !== a.id) continue;
    const row = document.querySelector('[data-status-strip="' + CSS.escape(a.id) + '"]');
    if (row) row.replaceWith(accountStatusStrip(a));
  }
  $('pool-pulse')?.replaceWith(hooks.poolPulseGrid());
  hooks.reconcileAccountList?.({ updateStatus: true, targetId: id || null });
  if (S.selectedAccountId && (!id || S.selectedAccountId === id)) hooks.renderAccountDrawer();
  restoreFocus(saved); restoreDisplacedAccountFocus(saved); keepDrawerFocus(saved);
}

async function requestPreference({ kind, checks, id, enabled, batch = false, onToast, onClearBatch }) {
  if (DEMO) { if (!batch) toast(L('Synthetic preview only. No Google request sent.', '僅為合成預覽，沒有發送 Google 請求。', '仅为合成预览，没有发送 Google 请求。')); return false; }
  if (!S.authenticated || (!batch && accountBusy())) return false;
  const previous = checks.get(id);
  if (previous?.pending) return false;
  const write = typeof enabled === 'boolean';
  const epoch = S.epoch, check = { pending: true };
  if (!batch) onClearBatch?.();
  checks.set(id, check);
  if (!batch) paintStatus(id);
  try {
    const options = write ? { method: 'PATCH', data: { enabled, confirmed: true } } : { method: 'POST', data: {} };
    const body = await api('/accounts/' + encodeURIComponent(id) + '/' + kind, options);
    const result = body?.[kind];
    if (write && result?.enabled !== enabled) throw { code: 'INVALID_RESPONSE' };
    check.enabled = result.enabled;
    check.checkedAt = result.checkedAt;
    if (write && !batch && S.epoch === epoch) toast(onToast(enabled));
    return true;
  } catch (error) {
    check.throttled = !write && Boolean(error?.code?.endsWith('_CHECK_THROTTLED'));
    const preserved = check.throttled && Boolean(previous?.checkedAt && !previous.failed && !previous.unconfirmed);
    if (preserved) Object.assign(check, { enabled: previous.enabled, checkedAt: previous.checkedAt });
    check.errorCode = error?.code || '';
    check.errorStatus = error?.status || null;
    check.unconfirmed = write;
    check.failed = !preserved;
    return false;
  } finally {
    check.pending = false;
    if (!batch && S.epoch === epoch && S.authenticated) paintStatus(id);
  }
}

const requestHistory = (id, enabled, batch = false) => requestPreference({
  kind: 'history', checks: historyChecks, id, enabled, batch,
  onClearBatch: () => { historyBatch = null; },
  onToast: on => on
    ? L('Gemini History turned on and verified.', '已開啟 Gemini 對話記錄並完成驗證。', '已开启 Gemini 对话历史记录并完成验证。')
    : L('Gemini History turned off and verified.', '已關閉 Gemini 對話記錄並完成驗證。', '已关闭 Gemini 对话历史记录并完成验证。'),
});
const requestMemory = (id, enabled, batch = false) => requestPreference({
  kind: 'memory', checks: memoryChecks, id, enabled, batch,
  onClearBatch: () => { memoryBatch = null; watermarkBatch = null; },
  onToast: on => on
    ? L('Gemini Memory turned on.', '已開啟 Gemini 記憶。', '已开启 Gemini 记忆。')
    : L('Gemini Memory turned off and verified.', '已關閉 Gemini 記憶並完成驗證。', '已关闭 Gemini 记忆并完成验证。'),
});
const requestWatermark = (id, enabled, batch = false) => requestPreference({
  kind: 'watermark', checks: watermarkChecks, id, enabled, batch,
  onClearBatch: () => { memoryBatch = null; watermarkBatch = null; },
  onToast: on => on
    ? L('Media Watermark turned on and verified.', '已開啟媒體浮水印並完成驗證。', '已开启媒体水印并完成验证。')
    : L('Media Watermark turned off and verified.', '已關閉媒體浮水印並完成驗證。', '已关闭媒体水印并完成验证。'),
});

async function eachAccount(ids, work) {
  let next = 0;
  async function worker() { while (next < ids.length) await work(ids[next++]); }
  await Promise.all([worker(), worker()]);
}

async function scanAccountStatus(trigger) {
  if (DEMO || accountBusy() || S.route !== 'accounts' || !S.authenticated || document.hidden) return;
  const manual = trigger === 'manual';
  const due = (S.accounts || []).filter(a => canManageStatus(a) && !historyChecks.get(a.id)?.pending && !memoryChecks.get(a.id)?.pending && !watermarkChecks.get(a.id)?.pending &&
    (manual || Date.now() - (statusChecked.get(a.id) ?? -Infinity) >= 300000));
  if (!due.length) return;
  const job = { waiting: new Set(due.map(a => a.id)), total: due.length };
  statusScan = job; historyBatch = null; memoryBatch = null; watermarkBatch = null; paintStatus();
  const current = () => statusScan === job && S.authenticated && S.route === 'accounts' && !document.hidden && (manual || S.auto);
  try {
    await eachAccount([...job.waiting], async id => {
      const account = activeAccount(id);
      if (!current() || !account) return;
      await requestHistory(id, undefined, true);
      if (!current()) return;
      await requestMemory(id, undefined, true);
      if (!current()) return;
      await requestWatermark(id, undefined, true);
      if (!current()) return;
      const last = Date.parse(account.subscription?.lastAttemptAt || account.subscription?.updatedAt || '');
      if (!subscriptionPending.has(id) && (manual || !Number.isFinite(last) || Date.now() - last >= 3600000)) {
        subscriptionPending.add(id);
        try {
          const { subscription } = await api('/accounts/' + encodeURIComponent(id) + '/subscription', { method: 'POST', data: {} });
          if (statusScan === job && activeAccount(id)) {
            activeAccount(id).subscription = subscription;
            subscriptionRefreshErrors.delete(id);
          }
        } catch (e) {
          if (statusScan === job && e.code !== 'SUBSCRIPTION_REFRESH_THROTTLED') subscriptionRefreshErrors.set(id, { code: e.code, message: safeError(e) });
        } finally { subscriptionPending.delete(id); }
      }
      if (statusScan !== job) return;
      statusChecked.set(id, Date.now()); job.waiting.delete(id); paintStatus(id);
    });
    if (current()) {
      // Reconcile server-computed routing eligibility, without refreshing the whole page.
      const { accounts } = await api('/accounts');
      if (current() && Array.isArray(accounts)) {
        for (const row of accounts) {
          const a = activeAccount(row.id);
          if (!a) continue;
          Object.assign(a, { subscription: row.subscription, planExcludedModels: row.planExcludedModels, modelStates: row.modelStates });
          const card = $('account-card-' + row.id);
          card?.querySelector('.model-chips')?.replaceWith(hooks.accountModelChips(a));
        }
        $('pool-pulse')?.replaceWith(hooks.poolPulseGrid());
        hooks.reconcileAccountList?.();
      }
    }
  } catch (error) { if (statusScan === job) toast(safeError(error)); }
  finally { if (statusScan === job) { statusScan = null; paintStatus(); } }
}

const subscriptionPending = new Set(), subscriptionRefreshErrors = new Map();
const SUBSCRIPTION_GROUP_ORDER = ['ultra', 'pro', 'plus', 'free', 'unknown'];
function accountSubscriptionKey(a) {
  const s = a?.subscription;
  if (!s || s.source !== 'official' || s.status !== 'ok') return 'unknown';
  if (s.tier === 'ultra' || s.tier === 'ultra_neon') return 'ultra';
  if (s.tier === 'pro' || s.tier === 'plus' || s.tier === 'free') return s.tier;
  return 'unknown';
}
function subscriptionGroupLabel(key, short = false) {
  return ({
    ultra: short ? 'Ultra' : 'Google AI Ultra',
    pro: short ? 'Pro' : 'Google AI Pro',
    plus: short ? 'Plus' : 'Google AI Plus',
    free: L('Free', '免費', '免费'),
    unknown: t('unknown'),
  })[key] || t('unknown');
}
const subscriptionTierLabel = tier => ({ free: L('Free', '免費'), plus: 'Google AI Plus', pro: 'Google AI Pro', ultra: 'Google AI Ultra', ultra_neon: L('Google AI Ultra · Neon tier', 'Google AI Ultra · Neon 層級') }[tier] || t('unknown'));
function subscriptionLabel(s) {
  const tier = subscriptionTierLabel(s.tier);
  if (s.status !== 'ok') return tier;
  if (s.promo === 'jio') return `${tier} · Jio`;
  if (s.promo === 'student') return `${tier} · ${L('Student', '學生優惠', '学生优惠')}`;
  return tier;
}
function compactSubscriptionLabel(s) {
  if (!s || s.status !== 'ok') return '?';
  const base = ({
    ultra: 'Ultra',
    ultra_neon: 'Ultra',
    pro: 'Pro',
    plus: 'Plus',
    free: L('Free', '免費', '免费'),
  })[s.tier] || '?';
  if (s.promo === 'jio') return `${base}·Jio`;
  if (s.promo === 'student') return `${base}·Edu`;
  return base;
}
function accountSubscriptionView(a) {
  const s = a.subscription || {}, pending = subscriptionPending.has(a.id);
  const refreshErr = subscriptionRefreshErrors.get(a.id);
  const throttled = refreshErr?.code === 'SUBSCRIPTION_REFRESH_THROTTLED';
  const failed = s.status === 'error' || (Boolean(refreshErr) && !throttled);
  const known = s.source === 'official' && s.status === 'ok' && s.tier && s.tier !== 'unknown' && !failed;
  const hasPrevious = !known && s.source === 'official' && s.updatedAt && s.tier && s.tier !== 'unknown';
  const blocked = quotaRefreshBlockReason(a);
  return el('section', { class: 'account-subscription', 'data-subscription': a.id, 'aria-label': L('Subscription tier', '訂閱層級') },
    el('div', { class: 'subscription-summary' }, el('h3', { class: 'help', style: 'font-size:inherit;font-weight:inherit' }, L('Subscription', '訂閱')), badge(known ? subscriptionLabel(s) : t('unknown'), known ? 'teal' : failed ? 'amber' : '', false, { 'data-subscription-tier': '' }),
      btn(pending ? L('Checking…', '查詢中…') : L('Check subscription', '查詢訂閱'), () => refreshAccountSubscription(a), { class: 'compact quiet', 'data-action': 'refresh-subscription', 'data-id': a.id, disabled: pending || Boolean(blocked), title: blocked || L('Read-only GetUserStatus tier; no generation or quota changes', '唯讀 GetUserStatus 層級，不會生成或更改配額') })),
    el('div', { class: 'subscription-meta help', role: 'status', 'aria-live': 'polite', 'data-subscription-feedback': '' },
      pending ? L('Checking Google subscription tier…', '正在查詢 Google 訂閱層級…') : throttled ? refreshErr.message : failed ? L('Current tier unknown — ', '目前層級未知 — ') + (refreshErr?.message || s.errorCode || 'SUBSCRIPTION_FETCH_FAILED') : known ? L('Google GetUserStatus access tier, not billing-owner proof.', 'Google GetUserStatus 回報的權限層級，不代表付款人證明。') : L('Not checked or no recognized tier returned.', '未查詢或未回報可識別層級。'),
      known && s.promo === 'jio' && el('span', {}, L('The gateway skips this account for Carbon and high-resolution images. Standard images still work.', '閘道不會用此 Jio 帳戶處理 Carbon 或高解像度圖片請求，仍可生成普通圖片。', '网关不会用此 Jio 账户处理 Carbon 或高分辨率图片请求，仍可生成普通图片。')),
      hasPrevious && el('span', {}, L('Last confirmed: ', '上次確認：') + subscriptionTierLabel(s.tier)),
      s.updatedAt && el('time', { datetime: s.updatedAt, title: s.updatedAt, 'data-subscription-observed': '' }, L('Last checked ', '上次查詢 ') + date(s.updatedAt))));
}
async function refreshAccountSubscription(account) {
  if (subscriptionPending.has(account.id)) return;
  if (DEMO) { toast(L('Synthetic preview only. No Google request sent.', '僅為合成預覽，沒有發送 Google 請求。')); return; }
  const epoch = S.epoch, returnFocus = document.activeElement?.dataset.action === 'refresh-subscription', inDrawer = Boolean($('account-drawer')?.contains(document.activeElement));
  subscriptionRefreshErrors.delete(account.id); subscriptionPending.add(account.id); hooks.render();
  try { await api(`/accounts/${encodeURIComponent(account.id)}/subscription`, { method: 'POST', data: {} }); if (S.epoch === epoch) await hooks.refresh(); }
  catch (error) { if (S.epoch === epoch && S.authenticated) { subscriptionRefreshErrors.set(account.id, { code: error?.code || '', message: safeError(error) }); await hooks.refresh(); } }
  finally {
    subscriptionPending.delete(account.id); hooks.render();
    if (returnFocus && S.epoch === epoch && S.authenticated && S.route === 'accounts' && !$('action-dialog')?.open && (!document.activeElement || document.activeElement === document.body || (inDrawer && document.activeElement === $('account-drawer')) || document.activeElement?.dataset.action === 'refresh-subscription')) {
      const drawer = $('account-drawer');
      const target = [...document.querySelectorAll(`[data-action="refresh-subscription"][data-id="${CSS.escape(account.id)}"]`)].find(n => inDrawer ? Boolean(drawer?.contains(n)) : !drawer?.contains(n));
      if (target && !target.disabled) { target.focus({ preventScroll: true }); if (inDrawer) ensureVisibleInDrawer(target); }
    }
  }
}

function clearPrivacyState() {
  subscriptionRefreshErrors.clear();
  historyChecks.clear();
  memoryChecks.clear();
  watermarkChecks.clear();
  historyBatch = null;
  memoryBatch = null;
  watermarkBatch = null;
  statusScan = null;
  statusChecked.clear();
}

function syncDemoPrivacy(accounts = []) {
  if (!DEMO) return;
  historyChecks.clear();
  memoryChecks.clear();
  watermarkChecks.clear();
  const checkedAt = new Date().toISOString();
  for (const a of accounts) {
    if (!canManageStatus(a)) continue;
    if (typeof a.demoHistory === 'boolean') historyChecks.set(a.id, { enabled: a.demoHistory, checkedAt });
    if (typeof a.demoMemory === 'boolean') memoryChecks.set(a.id, { enabled: a.demoMemory, checkedAt });
    if (typeof a.demoWatermark === 'boolean') watermarkChecks.set(a.id, { enabled: a.demoWatermark, checkedAt });
  }
}

hooks.syncDemoPrivacy = syncDemoPrivacy;

export {
  historyChecks,
  memoryChecks,
  watermarkChecks,
  conversationStates,
  statusChecked,
  subscriptionPending,
  subscriptionRefreshErrors,
  clearPrivacyState,
  accountConversationsDangerView,
  accountPrivacyView,
  memoryPanel,
  historyPulse,
  accountStatusStrip,
  accountBusy,
  confirmHistoryChange,
  confirmMemoryChange,
  scanAccountStatus,
  SUBSCRIPTION_GROUP_ORDER,
  accountSubscriptionKey,
  subscriptionGroupLabel,
  subscriptionTierLabel,
  subscriptionLabel,
  compactSubscriptionLabel,
  accountSubscriptionView,
  refreshAccountSubscription,
};
