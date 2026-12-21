/* Daily admin contract: Accounts first; three horizontal daily destinations. White/zinc
 * and charcoal surfaces, one blue accent, 4/8px spacing, 8px controls/12px panels.
 * Identity, enable, Current usage then Weekly limit, Test, More. Never infer quota
 * identities from positions/paths; unknown stays unknown. Technical evidence is opt-in.
 * Visible-session read-only bulk refresh, never background generation or OAuth. */
'use strict';
const $ = id => document.getElementById(id);
const DEMO = new URLSearchParams(location.search).get('demo') === '1';
const pref = key => { try { return localStorage.getItem(key); } catch { return null; } };
const savePref = (key, value) => { try { localStorage.setItem(key, value); } catch { /* Storage is optional. */ } };
const savedLang = pref('gemini_lang') || '';
const S = {
  lang: savedLang === 'zh-CN' ? 'zh-CN' : /^(zh|zh-HK)$/.test(savedLang) ? 'zh-HK' : 'en',
  theme: pref('gemini_theme') === 'light' ? 'light' : 'dark',
  authenticated: false, authRequired: true, checkingSession: !DEMO, csrf: '', epoch: 0, routeEpoch: 0, overview: null, accounts: null, keys: null,
  demoScenario: 'sample', demoFault: false,
  settings: null, draft: null, diagnostics: null, lastLoaded: null, error: '', loading: false,
  route: 'accounts', auto: pref('gemini_quota_auto') !== 'false', timer: null, nextAuto: 0, bulkJob: null, bulkBusy: false, bulkError: '', bulkPoll: null, accountQuery: '', accountStatus: '', accountAttention: false, sessionQuery: '',
  filters: { query: '', status: '', model: '', account: '', page: 1, size: 10 },
  clientModel: '', testModel: '', snippet: 'curl', prompt: '', output: '', testBusy: false, testError: '', testResult: null,
  settingsBusy: false, settingsError: '', settingsSaved: false, loginError: '',
  configCopied: false, lastInspectedRequestId: '', accountNotice: '', loginAcceptTerms: false,
  enterRoute: true, pendingRouteFocus: false, deepLink: {}, diagnosticsOpen: false, capabilitiesOpen: false, folds: {}, accountCategory: '',
  accountQuickFilter: '', selectedAccountId: '', pendingAccountLookup: '', preset: 'codex', drawerReturnFocus: null,
  prefixCache: null, prefixCacheBusy: false, prefixCacheError: '',
  starPromptDismissed: pref('gemini_star_prompt_dismissed') === '1',
};
const GITHUB_REPO_URL = 'https://github.com/ShawTim/gemini-app2api';
const GEMINI_ACTIVITY_URL = 'https://myactivity.google.com/product/gemini';
const updates = { auto: pref('gemini_check_updates') === 'true', busy: false, result: null, next: 0 };
const revealedKeys = new Map();
const ZH_CN_PHRASES = [
  ['工作階段', '会话'], ['登入階段', '登录会话'], ['中繼資料', '元数据'], ['重新整理', '刷新'],
  ['重新導向', '重定向'], ['重新登入', '重新登录'], ['剪貼簿', '剪贴板'], ['用戶端', '客户端'],
  ['客戶端', '客户端'], ['設定檔', '配置文件'], ['識別碼', '标识'], ['連接埠', '端口'],
  ['位元組', '字节'], ['伺服器', '服务器'], ['瀏覽器', '浏览器'], ['提示詞', '提示词'],
  ['營運管理', '运维管理'], ['閘道', '网关'], ['帳戶', '账户'], ['金鑰', '密钥'],
  ['本機', '本地'], ['私隱', '隐私'], ['網路', '网络'], ['網絡', '网络'],
  ['登入', '登录'], ['登出', '退出登录'], ['電郵', '邮箱'], ['檔案', '文件'],
  ['設定', '设置'], ['預設', '默认'], ['儲存', '保存'], ['匯出', '导出'],
  ['資訊', '信息'], ['訊息', '消息'], ['回覆', '回复'], ['回應', '响应'],
  ['連線', '连接'], ['逾時', '超时'], ['並行', '并发'], ['支援', '支持'],
  ['相容', '兼容'], ['運作', '运行'], ['檢視', '查看'], ['載入', '加载'],
  ['搜尋', '搜索'], ['篩選', '筛选'], ['複製', '复制'], ['撤銷', '撤销'],
  ['建立', '创建'], ['示範', '演示'], ['憑證', '凭据'], ['驗證', '验证'],
  ['封鎖', '阻止'], ['公網', '公网'], ['位址', '地址'], ['分頁', '标签页'],
  ['雜湊', '哈希'], ['軟錯誤', '软错误'], ['紀錄', '记录'], ['筆數', '条数'],
  ['套用', '应用'], ['切換', '切换'], ['顯示', '显示'], ['隱藏', '隐藏'],
  ['進階', '高级'], ['暫時', '临时'], ['過往', '历史'], ['唔代表', '不代表'],
  ['唔需要', '不需要'], ['唔係', '不是'], ['唔會', '不会'], ['呢個', '这个'],
  ['先能', '才能'], ['先可', '才可'], ['先確認', '再确认'], ['喺此', '在此'],
  ['喺本機', '在本地'], ['今次', '本次'], ['嘅', '的'], ['咗', '了'],
  ['喺', '在'], ['唔', '不'], ['僅', '仅'], ['亦', '也'],
];
const ZH_CN_TRAD = '並佈來係個偵備傳僅優儲允內兩別則動務匯區協卻參員啟單嘗圍圖執報境增實寫將專尋對導尚層屬帳延後徑從復態憑憶應戶捨採探接控換據擇擬敗數斷於明晰時暫會期條棄概構標樣橋機檔檢欄權次歡歷段沒測游源準滿瀏為無營狀獨環產畫當登發盡監確碼稱稽稿穩空窗站端筆範簽簿籤精紀約級細終組結絕絡統綁網綴緒線緩總繁繼續置義耗聯脈致與舊草薦藏處衝補裡製複覆見規視覽觀言訂計訊託記設許診詞詢試話詳誌認語誤說請證識議護讀變費貼資起蹤軟較載輪輸轉迎返追送透這速連週進逾運過道達遠適遲選還部郵銷錄錯鎖鐘鑰閉開間閘閱關限階際障隨隱集雙雜離零電需露響頁項須預題額類顯餘驗驟體鮮點';
const ZH_CN_SIMP = '并布来系个侦备传仅优储允内两别则动务汇区协却参员启单尝围图执报境增实写将专寻对导尚层属帐延后径从复态凭忆应户舍采探接控换据择拟败数断于明晰时暂会期条弃概构标样桥机档检栏权次欢历段没测游源准满浏为无营状独环产画当登发尽监确码称稽稿稳空窗站端笔范签簿签精纪约级细终组结绝络统绑网缀绪线缓总繁继续置义耗联脉致与旧草荐藏处冲补里制复复见规视览观言订计讯托记设许诊词询试话详志认语误说请证识议护读变费贴资起踪软较载轮输转迎返追送透这速连周进逾运过道达远适迟选还部邮销录错锁钟钥闭开间闸阅关限阶际障随隐集双杂离零电需露响页项须预题额类显余验骤体鲜点';
const ZH_CN_MAP = new Map([...ZH_CN_TRAD].map((ch, idx) => [ch, ZH_CN_SIMP[idx]]));
function toZhCN(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (const [from, to] of ZH_CN_PHRASES) {
    if (out.includes(from)) out = out.replaceAll(from, to);
  }
  let res = '';
  for (const ch of out) res += ZH_CN_MAP.get(ch) || ch;
  return res;
}
const L = (en, zhHK, zhCN) => S.lang === 'zh-HK' ? zhHK : S.lang === 'zh-CN' ? (zhCN ?? toZhCN(zhHK)) : en;
const words = {
  overview: ['Overview', '總覽', '总览'], accounts: ['Accounts', '帳戶', '账户'],
  sessions: ['Sessions & failovers', '工作階段與故障轉移', '会话与故障转移'], requests: ['Requests & errors', '請求與錯誤', '请求与错误'],
  models: ['Client setup', '客戶端設定', '客户端配置'], playground: ['Test request', '測試請求', '测试请求'], keys: ['API keys', 'API 金鑰', 'API 密钥'], settings: ['Settings', '設定', '设置'],
  'prefix-cache': ['Prefix cache', '前綴重用', '前缀复用'],
  ready: ['Signed in', '已登入', '已登录'], signed_in: ['Signed in', '已登入', '已登录'], cooldown: ['Cooldown', '冷卻中', '冷却中'], auth_error: ['Authentication error', '驗證失敗', '认证失败'],
  login_required: ['Login required', '需要登入', '需要登录'], disabled: ['Disabled', '已停用', '已停用'], unknown: ['Unknown', '未知', '未知'],
  cancel: ['Cancel', '取消', '取消'], close: ['Close', '關閉', '关闭'], confirm: ['Confirm', '確認', '确认'], loading: ['Loading…', '讀取中…', '加载中…'],
  refresh: ['Refresh', '重新整理', '刷新'], retry: ['Try again', '重試', '重试'], account: ['Account', '帳戶', '账户'],
  status: ['Status', '狀態', '状态'], model: ['Model', '模型', '模型'], time: ['Time', '時間', '时间'], latency: ['Latency', '延遲', '延迟'],
  requestsCount: ['Requests', '請求數', '请求数'], errors: ['Errors', '錯誤', '错误'], label: ['Label', '標籤', '标签'],
  enable: ['Enable', '啟用', '启用'], disable: ['Disable', '停用', '停用'], remove: ['Remove', '移除', '移除'], rename: ['Rename', '重新命名', '重命名'],
  export: ['Export metadata', '匯出中繼資料', '导出元数据'], previous: ['Previous', '上一頁', '上一页'], next: ['Next', '下一頁', '下一页'],
  empty: ['Nothing here yet', '暫無紀錄', '暂无记录'], noMatch: ['No matching records', '沒有符合的紀錄', '没有匹配的记录'],
  copy: ['Copy', '複製', '复制'], copied: ['Copied to clipboard.', '已複製到剪貼簿。', '已复制到剪贴板。'],
  copyFailed: ['Clipboard unavailable. Select the text and copy manually.', '無法使用剪貼簿，請選取文字手動複製。', '剪贴板不可用，请选中文本手动复制。'],
  saved: ['Changes saved.', '已儲存變更。', '已保存更改。'], logout: ['Sign out', '登出', '退出登录'], demo: ['Demo', '示範', '演示'],
};
const failoverReasons = {
  quota: ['Quota exhausted', '配額耗盡', '配额耗尽'],
  rate_limit: ['Rate limit', '速率限制', '速率限制'],
  transient: ['Temporary upstream failure', '暫時上游故障', '临时上游故障'],
  network_error: ['Temporary network failure', '暫時網絡故障', '临时网络故障'],
  auth: ['Authentication rejected', '驗證被拒', '认证被拒'],
  auth_error: ['Authentication rejected', '驗證被拒', '认证被拒'],
  precondition: ['Upstream precondition rejected', '上游前置條件被拒', '上游前置条件被拒'],
  other: ['Upstream failure', '上游錯誤', '上游错误'],
  account_unavailable: ['Account unavailable', '帳戶未能使用', '账户不可用'],
  requested_model_changed: ['Requested model changed', '請求模型已變更', '请求模型已变更'],
  empty_response: ['Empty response recovered', '空白回應後重試', '空响应后已恢复'],
  short_output: ['Replaced a too-short fragment', '取代過短輸出後重試', '已替换过短片段'],
  transport: ['Transport interruption recovered', '傳輸中斷後重試', '传输中断后已恢复'],
  provider_soft_error: ['Provider soft-error recovered', '供應商軟錯誤後重試', '供应商软错误后已恢复'],
  tool_protocol: ['Tool format recovered', '工具格式錯誤後重試', '工具格式错误后已恢复'],
  incomplete_response: ['Incomplete response recovered', '不完整回應後重試', '不完整响应后已恢复'],
};
const I18N = {
  en: Object.fromEntries([...Object.entries(words), ...Object.entries(failoverReasons)].map(([k, [en]]) => [k, en])),
  'zh-HK': Object.fromEntries([...Object.entries(words), ...Object.entries(failoverReasons)].map(([k, [, zh]]) => [k, zh])),
  'zh-CN': Object.fromEntries([...Object.entries(words), ...Object.entries(failoverReasons)].map(([k, [, , cn]]) => [k, cn])),
};
const t = key => (I18N[S.lang] || I18N.en)[key] || key;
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
function panel(title, sub, body, action = null, attrs = {}) { return el('section', { class: 'panel', ...attrs }, el('header', { class: 'panel-head' }, el('div', {}, el('h2', {}, title), sub && el('p', {}, sub)), action), body); }
const body = (...nodes) => el('div', { class: 'panel-body' }, nodes);
const definition = pairs => el('dl', { class: 'definition' }, pairs.map(([key, value]) => [el('dt', {}, key), el('dd', {}, value ?? '—')]));
const accountName = id => (S.accounts || S.overview?.accounts || []).find(a => a.id === id)?.label || id || '—';
const accountDisplayName = a => a.label || a.id || L('Unnamed account', '未命名帳戶');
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
const isNormalRequest = r => ['/v1/chat/completions', '/v1/responses', '/mcp'].includes(r?.path);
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
function routeHash(route, params = {}) { const query = new URLSearchParams(); for (const [key, value] of Object.entries(params)) if (typeof value === 'string' && value) query.set(key, value.slice(0, 180)); return `#${route}${query.size ? `?${query}` : ''}`; }
function readRouteHash() { const [name, query = ''] = location.hash.slice(1).split('?'); return { route: Object.hasOwn(descriptions, name) ? name : 'accounts', params: new URLSearchParams(query) }; }
function toast(message) { const target = $('toast'); target.textContent = message; target.hidden = false; clearTimeout(toast.timer); toast.timer = setTimeout(() => { target.hidden = true; }, 5000); }
async function copy(value, message = t('copied')) { try { await navigator.clipboard.writeText(value); toast(message); return true; } catch { toast(t('copyFailed')); return false; } }
function download(name, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob); const a = el('a', { href: url, download: `admin-${DEMO ? 'demo-' : ''}${name}.json` });
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(L('JSON exported locally. No secrets or model content included.', '已在本機匯出 JSON，不包含秘密或模型內容。'));
}
function applyPreferences() { document.documentElement.lang = S.lang; document.documentElement.dataset.theme = S.theme; document.title = `Gemini App2API · ${L('Operations', '營運管理')}`; $('skip-link').textContent = L('Skip to content', '跳至內容'); }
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
        'data-lang': code,
        'aria-pressed': String(S.lang === code),
        'aria-label': full,
        title: full,
      }))),
    btn(icon(S.theme === 'dark' ? 'sun' : 'moon'), () => { S.theme = S.theme === 'dark' ? 'light' : 'dark'; savePref('gemini_theme', S.theme); render(); }, { id: 'theme-toggle', class: 'icon-button', 'aria-label': L('Toggle light / dark theme', '切換日間／夜間主題', '切换浅色／深色主题') }),
  ];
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
    MCP_DISABLED: L('The MCP endpoint (POST /mcp) is disabled in Settings.', 'MCP 端點（POST /mcp）已在設定中停用。'),
    NATIVE_YOUTUBE_DISABLED: L('Native YouTube analysis (native_youtube) is disabled in Settings.', '原生 YouTube 影片分析（native_youtube）已在設定中停用。'),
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
    INVALID_PREFIX_CACHE_CLEAR: L('Invalid prefix-cache clear request. Please refresh and try again.', '無效的前綴重用清理請求，請重新整理後重試。', '无效的前缀复用清理请求，请刷新后重试。'),
    ACCOUNT_NOT_FOUND: L('This account was not found. Refresh to view the latest pool.', '找不到此帳戶，請重新整理以檢視最新帳戶池。', '找不到此账户，请刷新以查看最新账户池。'),
    DEMO_ONLY: L('Demo only: this action did not contact a provider.', '僅為示範，此操作沒有連接供應商。'),
  };
  return `${messages[code] || L('The operation failed. Your current view and input have been retained. Check sanitized server diagnostics.', '操作失敗，已保留目前畫面及輸入。請檢查已清理的伺服器診斷資料。')} (${code}${error?.status ? ` · HTTP ${error.status}` : ''})`;
}
async function api(path, { method = 'GET', data, signal, onResponse } = {}) {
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
    const error = { code: payloadCode || (response.status === 401 ? (path === '/login' ? 'INVALID_PASSWORD' : 'UNAUTHORIZED') : 'REQUEST_FAILED'), status: response.status };
    if (response.status === 401 && path !== '/login' && payloadCode === 'ADMIN_LOGIN_REQUIRED') expireSession();
    throw error;
  }
  return result || {};
}
function expireSession() {
  modelTests.clear(); revealedKeys.clear();
  quotaRefreshErrors.clear(); subscriptionRefreshErrors.clear(); historyChecks.clear(); memoryChecks.clear(); historyBatch = null; memoryBatch = null; accountDisclosures.clear();
  statusScan = null; statusChecked.clear();
  S.epoch++; S.routeEpoch++; S.authenticated = false; S.csrf = ''; S.overview = null; S.accounts = null; S.keys = null; S.settings = null; S.draft = null; S.diagnostics = null; S.prefixCache = null; S.prefixCacheBusy = false; S.prefixCacheError = ''; S.configCopied = false; S.lastInspectedRequestId = ''; S.folds = {}; S.deepLink = {}; S.accountNotice = '';
  S.accountQuery = ''; S.accountStatus = ''; S.accountAttention = false; S.accountCategory = ''; S.accountQuickFilter = ''; S.selectedAccountId = ''; S.pendingAccountLookup = ''; closeAccountDrawer(false);
  S.loginAcceptTerms = false;
  S.lastLoaded = null; S.error = ''; S.settingsError = ''; S.settingsSaved = false; S.diagnosticsError = ''; S.testError = '';
  S.prompt = ''; S.output = ''; S.testResult = null; S.loginError = L('Your session has expired. Sign in again.', '登入階段已過期，請重新登入。');
  clearInterval(S.timer); clearTimeout(S.bulkPoll); S.timer = null; S.bulkPoll = null; S.bulkJob = null; S.bulkBusy = false; S.bulkError = ''; S.nextAuto = 0; S.loading = false;
  if (S.testController) S.testController.abort(); closeDialog();
  if (!S.authRequired && !S.checkingSession) { S.checkingSession = true; void boot(); } else render();
}
function brandMark() {
  return el('span', { class: 'brand-mark', 'aria-hidden': true },
    el('img', { src: './logo.png', alt: '', width: 24, height: 24 }));
}
function versionTag() {
  const raw = String(S.overview?.version || '').trim();
  if (!raw) return '';
  return raw.startsWith('v') ? raw : `v${raw}`;
}
function brand(showVersion = false) { const v = showVersion ? versionTag() : ''; return el('div', { class: 'brand' }, brandMark(), el('div', {}, el('strong', {}, 'Gemini App2API'), el('small', {}, L('Operations console', '營運管理台'))), v && el('span', { class: 'version-pill' }, v)); }
function renderLogin() {
  if (S.checkingSession) { $('app').replaceChildren(el('main', { id: 'main', class: 'login-area', 'aria-busy': 'true' }, el('p', { role: 'status' }, L('Opening workspace…', '正在開啟工作區…')))); return; }
  const password = el('input', { id: 'admin-password', type: 'password', name: 'password', required: true, autocomplete: 'current-password', maxlength: '1024', disabled: S.checkingSession });
  const error = notice(S.loginError, 'rose', { id: 'login-error', role: 'alert', hidden: !S.loginError });
  const submit = el('button', { type: 'submit', class: 'primary', id: 'login-submit', disabled: S.checkingSession }, S.checkingSession ? L('Checking session…', '正在檢查登入階段…') : L('Sign in to workspace', '登入工作區'), icon('arrow'));
  const form = el('form', { id: 'login-form', onSubmit: async event => {
    event.preventDefault(); if (submit.disabled) return; submit.disabled = true; password.readOnly = true; submit.textContent = t('loading'); error.hidden = true;
    try {
      const result = await api('/login', { method: 'POST', data: { password: password.value } });
      if (!result.csrf) throw { code: 'INVALID_RESPONSE' };
      password.value = ''; S.csrf = result.csrf; S.authRequired = result.authRequired !== false; S.authenticated = true; S.loginError = ''; applyRouteFromHash(); render(); await refresh();
    } catch (err) { S.loginError = safeError(err); error.textContent = S.loginError; error.hidden = false; password.focus(); }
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
const descriptions = {
  overview: () => L('Status and recent activity.', '服務狀態與最近活動。'),
  accounts: () => L('Check plans, usage and chat history across your accounts.', '查看各帳戶的訂閱、用量和對話記錄設定。', '查看各账户的订阅、用量和对话历史记录设置。'),
  sessions: () => L('Follow sticky account assignments and recorded routing changes.', '追蹤固定帳戶分配及已記錄的路由變更。'),
  requests: () => L('Inspect recent outcomes. Request metadata only; never prompts or replies.', '檢視近期結果。僅顯示請求中繼資料，不含提示詞或回覆。'),
  models: () => L('Connect your app using the OpenAI-compatible API.', '透過 OpenAI 相容 API 連接你的應用程式。'),
  playground: () => L('Send a message and check the response.', '發送訊息，檢查模型回應。'),
  keys: () => L('Credentials for API clients, separate from your admin session.', '供 API 客戶端使用的憑證，與管理員登入階段分開。'),
  'prefix-cache': () => L('Inspect live in-memory continuation handles per account and clear RAM entries manually.', '檢視各帳戶即時記憶體續接游標，並手動清理記憶體項目。', '查看各账户实时内存续接游标，并手动清理内存条目。'),
  settings: () => L('Bound resource usage and inspect privacy-conscious diagnostics.', '限制資源用量，檢視注重私隱的診斷資料。'),
};
function routeActions() {
  if (S.route === 'accounts') return [btn([icon('refresh'), L('Refresh all', '全部更新')], () => startBulkRefresh('manual'), { id: 'refresh-all', class: 'primary', disabled: S.bulkBusy || S.loading, title: L('Refresh usage, subscription and chat history settings. No model calls.', '更新帳戶用量、訂閱和對話記錄設定，不會呼叫模型。') }), signInControls()];
  if (S.route === 'keys') return btn([icon('plus'), L('Create key', '建立金鑰')], createKey, { id: 'create-key', class: 'primary' });
  if (S.route === 'requests') return btn([icon('download'), t('export')], () => exportRequests(), { id: 'export-requests', disabled: !S.overview });
  if (S.route === 'prefix-cache') return btn([icon('refresh'), t('refresh')], () => refresh(), { id: 'refresh-prefix-cache', disabled: S.loading || S.prefixCacheBusy });
  return null;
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
  const body = $('drawer-body');
  if (!body || !target || typeof body.contains !== 'function' || !body.contains(target) || typeof body.getBoundingClientRect !== 'function' || typeof target.getBoundingClientRect !== 'function') return;
  const bodyRect = body.getBoundingClientRect(), targetRect = target.getBoundingClientRect();
  if (!bodyRect.height || !targetRect.height) return;
  const pad = 12;
  if (targetRect.top < bodyRect.top + pad) {
    body.scrollTop -= (bodyRect.top + pad) - targetRect.top;
  } else if (targetRect.bottom > bodyRect.bottom - pad) {
    body.scrollTop += targetRect.bottom - (bodyRect.bottom - pad);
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
function fold(id, title, content, initiallyOpen = false, attrs = {}) {
  const existing = $(id), open = existing ? existing.open : S.folds[id] ?? initiallyOpen;
  return el('details', { id, ...attrs, open, onToggle: event => { if (event.currentTarget.isConnected) S.folds[id] = event.currentTarget.open; } }, el('summary', { id: `${id}-toggle`, onClick: event => { S.folds[id] = !event.currentTarget.parentElement.open; } }, title), content);
}
function navLink(route) { return link(route, [icon(route), el('span', {}, t(route))], { 'data-route': route, 'aria-current': S.route === route ? 'page' : null }); }
function autoRefreshControl() {
  return el('label', { class: 'check-label auto-refresh' }, el('input', { id: 'auto-refresh', type: 'checkbox', role: 'switch', checked: S.auto, onChange: event => { S.auto = event.target.checked; savePref('gemini_quota_auto', String(S.auto)); if (S.auto) S.nextAuto = 0; scheduleRefresh(); maybeAutoRefresh(); } }), L('Auto refresh every 5 min', '每 5 分鐘自動更新', '每 5 分钟自动刷新'));
}
function desktopNavigation() {
  return el('nav', { class: 'daily-nav', 'aria-label': L('Main navigation', '主要導覽') }, ['accounts', 'keys', 'settings'].map(navLink));
}
function gatewayBaseUrl() { return location.protocol === 'file:' ? 'http://127.0.0.1:18989/v1' : `${location.origin}/v1`; }
function gatewayMcpUrl() { return location.protocol === 'file:' ? 'http://127.0.0.1:18989/mcp' : `${location.origin}/mcp`; }
function mcpEndpointEnabled() { return (S.settings?.mcpEnabled ?? S.overview?.settings?.mcpEnabled) !== false; }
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
  S.starPromptDismissed = true;
  savePref('gemini_star_prompt_dismissed', '1');
  render();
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
  const topbar = el('header', { class: 'topbar' }, brand(true), desktopNavigation(), el('div', { class: 'toolbar' },
    el('div', { class: 'endpoint-pill', id: 'topbar-endpoint' }, el('span', { class: 'live-dot', 'aria-hidden': true }), mono(base), btn(t('copy'), () => copy(base), { class: 'compact quiet', 'aria-label': L('Copy gateway Base URL', '複製閘道 Base URL') })),
    btn([icon('models'), L('Client setup', '客戶端設定')], () => goto('models'), { id: 'shortcut-models', class: `topbar-shortcut quiet${S.route === 'models' ? ' is-active' : ''}` }),
    btn([icon('prefix-cache'), t('prefix-cache')], () => goto('prefix-cache'), { id: 'shortcut-prefix-cache', class: `topbar-shortcut quiet${S.route === 'prefix-cache' ? ' is-active' : ''}` }),
    btn([icon('playground'), t('playground')], () => goto('playground'), { id: 'shortcut-playground', class: `topbar-shortcut quiet${S.route === 'playground' ? ' is-active' : ''}` }),
    settingsDirty() && S.route !== 'settings' && link('settings', L('Unsaved settings draft', '有未儲存設定草稿'), { class: 'draft-indicator', id: 'settings-draft-indicator' }),
    topbarStarControl(),
    preferenceControls(),
    S.authRequired && btn(icon('logout'), logout, { id: 'logout', class: 'icon-button quiet', 'aria-label': t('logout') })));
  const demoBanner = DEMO && el('div', { class: 'demo-banner', id: 'demo-banner' }, badge(L('DEMO', '示範')), el('span', {}, L('Synthetic data · simulated refresh · no provider traffic.', '合成資料 · 模擬更新 · 不會連接供應商。')), el('label', { class: 'demo-scenario row' }, L('Scenario', '情境'), select('demo-scenario', [['sample', L('Sample activity', '活動樣本')], ['empty', L('Empty workspace', '空白工作區')], ['auth', L('Account errors', '帳戶錯誤')], ['quota', L('Quota fixture', '配額範例')], ['failure', L('API error fixture', 'API 錯誤範例')]], S.demoScenario, setDemoScenario)), el('a', { href: exitDemo.href }, L('Exit demo ↗', '離開示範 ↗')));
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
function select(id, options, value, action) {
  const node = el('select', { id, onChange: event => action(event.target.value) }, options.map(([v, label]) => el('option', { value: v }, label)));
  node.value = String(value ?? ''); return node;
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
  return S.auto && S.authenticated && S.accounts !== null && !document.hidden && !S.bulkBusy && !S.loading && !S.actionBusy && !S.prefixCacheBusy && !S.settingsBusy && !settingsDirty() && !$('action-dialog').open && !S.testBusy && ![...modelTests.values()].some(r => r.status === 'busy') && !quotaPending.size && !subscriptionPending.size && !document.activeElement?.matches('textarea,input:not([type="checkbox"]):not([type="radio"]),select:not(#account-status):not(#account-test-model)');
}
function maybeAutoRefresh() {
  if (canAutoRefresh() && Date.now() >= S.nextAuto) void startBulkRefresh('auto');
  if (updates.auto && S.authenticated && !document.hidden && Date.now() >= updates.next) void checkVersion(false);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) maybeAutoRefresh(); });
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
      quotaRefreshErrors.set(result.accountId, L('Could not get newer data.', '未能取得較新資料。'));
    }
    if (['updated', 'missing', 'failed', 'skipped'].includes(result.status)) terminalCount++;
  }
  const saved = captureFocus();
  if (S.route === 'overview' && terminalCount > 0) {
    updateContent();
  } else {
    const resultsHost = $('accounts-results');
    if (resultsHost && terminalCount > 0) {
      const renderedIds = [...resultsHost.querySelectorAll('[data-account-card]')].map(n => n.dataset.accountCard);
      const nextIds = filteredAccounts(S.accounts || []).map(a => a.id);
      const sameCards = renderedIds.length === nextIds.length && renderedIds.every((id, idx) => id === nextIds[idx]);
      if (!sameCards) {
        resultsHost.replaceChildren(accountResults());
      } else {
        for (const result of job.results) {
          if (!['updated', 'missing', 'failed', 'skipped'].includes(result.status)) continue;
          const account = S.accounts?.find(a => a.id === result.accountId);
          const target = document.querySelector(`[data-daily-quota="${CSS.escape(result.accountId)}"]`);
          if (account && target) target.replaceWith(dailyQuota(account));
        }
      }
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
        await refresh(); return;
      }
      S.bulkError = safeError(error);
    }
    S.bulkBusy = false; updateBulkUI();
  }, 700);
}
async function refresh() {
  if (!S.authenticated) return;
  if (S.loading) { S.refreshQueued = true; return; }
  S.refreshQueued = false;
  const epoch = S.epoch; const route = S.route; const lookupEpoch = S.routeEpoch; S.loading = true; S.error = ''; render();
  try {
    const overview = await api('/overview');
    if (!overview || !Array.isArray(overview.accounts) || !Array.isArray(overview.requests) || !overview.metrics) throw { code: 'INVALID_RESPONSE' };
    if (epoch !== S.epoch || !S.authenticated) return;
    S.overview = overview; S.accounts = overview.accounts; S.lastLoaded = new Date().toISOString();
    if (!S.settings) S.settings = overview.settings;
    if (route === 'accounts') { const result = await api('/accounts'); if (!Array.isArray(result.accounts)) throw { code: 'INVALID_RESPONSE' }; if (epoch === S.epoch) S.accounts = result.accounts; }
    if (route === 'keys') { const result = await api('/keys'); if (!Array.isArray(result.keys)) throw { code: 'INVALID_RESPONSE' }; if (epoch === S.epoch) S.keys = result.keys; }
    if (route === 'prefix-cache') { const result = await api('/prefix-cache'); if (!result || typeof result !== 'object' || !Array.isArray(result.accounts)) throw { code: 'INVALID_RESPONSE' }; if (epoch === S.epoch) { S.prefixCache = result; S.prefixCacheError = ''; } }
    if (route === 'settings') { const result = await api('/settings'); if (!editableSettings.every(key => key in result)) throw { code: 'INVALID_RESPONSE' }; if (epoch === S.epoch) S.settings = result; }
  } catch (error) { if (epoch === S.epoch && S.authenticated) S.error = safeError(error); }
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
    S.accountQuery = ''; S.accountStatus = ''; S.accountAttention = false; S.accountCategory = ''; S.accountQuickFilter = '';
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
const quotaPending = new Set();
const quotaPercentLabel = (q, row) => q.source === 'official' && q.provider === 'google-robin' && row.percentMeaning === 'used' ? L('Used', '已用') : L('Provider percentage (meaning unspecified)', '供應商百分比（未指明含義）');
const quotaTimestampLabel = (q, row) => q.source === 'official' && q.provider === 'google-robin' && row.timestampMeaning === 'window_refresh' ? L('Usage window refreshes: ', '用量視窗更新時間：') : L('Google quota time: ', 'Google 配額時間：');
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
    rows.map(row => el('div', { class: 'overview-quota-row' }, el('span', {}, row.label), el('strong', { class: 'number' }, `${quotaPercentLabel(q, row)}: ` + (finite(row.providerPercent) ? `${num(row.providerPercent)}%` : L('Not supplied', '未提供'))), finite(row.providerPercent) && el('div', { class: 'mini-bar', 'aria-hidden': 'true' }, el('span', { style: `width:${Math.max(0, Math.min(100, row.providerPercent))}%` })), el('small', { class: 'quota-time' }, quotaTimestampLabel(q, row), row.providerTimestamp ? el('time', { datetime: row.providerTimestamp, title: row.providerTimestamp }, date(row.providerTimestamp)) : '—'))),
    budgets.map((budget, index) => el('div', { class: 'overview-quota-row' }, el('span', {}, L(`Budget ${index + 1} · scope not supplied`, `額度 ${index + 1} · 未提供適用範圍`)), el('strong', { class: 'number' }, finite(budget.available) || finite(budget.max) ? `${finite(budget.available) ? num(budget.available) : '—'} / ${finite(budget.max) ? num(budget.max) : '—'}` : L('Not supplied', '未提供')), finite(budget.remainingPercent) && el('small', {}, L('Remaining: ', '剩餘：') + `${num(budget.remainingPercent)}%`))),
    known && !rows.length && !budgets.length && el('p', { class: 'help' }, L('Quota not supplied', '未提供額度')),
    el('small', { class: 'quota-time' }, q.updatedAt ? L('Observed ', '觀察時間 ') + date(q.updatedAt) : L('Observation time not supplied', '未提供觀察時間')),
    failed && el('small', { class: 'help' }, L('Showing previous values. Refresh on the account page.', '顯示上次數字，可到帳戶頁更新。')));
}
// Account-page contract: provider values lead; local activity and technical evidence stay separate.
const accountDisclosures = new Set(), quotaRefreshErrors = new Map();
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
function quotaRefreshBlockReason(a) {
  if (!a.enabled) return L('Enable this account to refresh.', '啟用此帳戶後先可更新。');
  if (a.authenticationStatus === 'login_required' || a.status === 'login_required') return L('Sign in again to refresh.', '重新登入後先可更新。');
  if (a.authenticationStatus === 'auth_error' || a.status === 'auth_error') return L('Reconnect this account to refresh.', '重新連接此帳戶後先可更新。');
  return '';
}
function bulkResultView(a) {
  const result = S.bulkJob?.results?.find(r => r.accountId === a.id);
  if (!result) return null;
  const status = { queued: L('Waiting', '等候中'), running: L('Checking', '查詢中'), updated: L('Usage updated', '用量已更新'), missing: L('No new usage values supplied', '未提供新用量數值'), failed: L('Lookup failed; saved values kept where available', '查詢失敗；如有已儲存數值會保留'), skipped: L('Skipped', '已略過') }[result.status] || t('unknown');
  const reason = { ACCOUNT_DISABLED: L('account disabled', '帳戶已停用'), ACCOUNT_LOGIN_REQUIRED: L('sign-in needed', '需要登入'), ACCOUNT_BUSY: L('account busy', '帳戶忙碌中'), QUOTA_REFRESH_THROTTLED: L('checked less than 30 seconds ago', '30 秒內已查詢'), QUOTA_SNAPSHOT_NEWER: L('newer saved usage kept', '保留較新用量') }[result.reason];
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
  const stamp = (label, value, attrs = {}) => el('span', { class: 'quota-time', ...attrs }, label, value ? el('time', { datetime: value, title: value }, date(value)) : '—');
  const blocked = quotaRefreshBlockReason(a), hasData = rows.length > 0 || budgets.length > 0 || refills.length > 0;
  const quotaErr = quotaRefreshErrors.get(a.id);
  const throttled = quotaErr?.code === 'QUOTA_REFRESH_THROTTLED';
  const failed = q.status === 'error' || (Boolean(quotaErr) && !throttled);
  const observedAt = r => r.observedAt || r.updatedAt || q.usageUpdatedAt || q.updatedAt;
  const commonObservation = rows.length > 0 && rows.every(r => observedAt(r) === observedAt(rows[0]));
  const feedback = pending
    ? L('Updating usage…', '正在更新用量…')
    : throttled ? quotaErr.message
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
      stamp(quotaTimestampLabel(q, r), r.providerTimestamp, { 'data-quota-provider-time': '' }),
      !commonObservation && stamp(L('Display observed: ', '顯示值觀察時間：'), observedAt(r), { 'data-quota-observed': '' }))),
    budgets.map((b, i) => el('div', { class: 'quota-tile quota-budget', 'data-quota-budget': '' },
      el('h4', {}, L(`Budget ${i + 1} · scope not supplied`, `額度 ${i + 1} · 未提供適用範圍`)),
      (finite(b.available) || finite(b.max)) && el('div', {}, el('span', { class: 'quota-time' }, L('Available / maximum', '可用／上限')), el('strong', { class: 'quota-value number' }, `${finite(b.available) ? num(b.available) : '—'} / ${finite(b.max) ? num(b.max) : '—'}`)),
      finite(b.remainingPercent) && el('span', {}, L('Remaining: ', '剩餘：') + `${num(b.remainingPercent)}%`),
      finite(b.providerPercent) && el('span', {}, L('Provider percentage (meaning unspecified): ', '供應商百分比（未指明含義）：') + `${num(b.providerPercent)}%`),
      b.unit != null && el('span', { class: 'quota-time' }, L('Provider unit code: ', '供應商單位代碼：') + b.unit),
      b.refillAt && stamp(L('Next refill: ', '下次補充：'), b.refillAt), stamp(L('Budget observed: ', '額度觀察時間：'), q.budgetsUpdatedAt || q.budgetUpdatedAt || q.updatedAt))),
    !rows.length && !budgets.length && el('div', { class: 'quota-unavailable' }, el('strong', {}, L('Quota not supplied', '未提供額度')), el('p', {}, known ? L('Google returned no usage values.', 'Google 沒有回傳用量數值。') : L('No provider quota snapshot. Local activity is shown separately.', '尚無供應商配額資料。本地活動會分開顯示。')), !refills.length && el('span', { class: 'quota-time' }, L('Refill / reset time not supplied', '未提供補充／重置時間')))),
    el('div', { class: 'quota-feedback', 'data-quota-feedback': '', 'data-state': pending ? 'pending' : failed ? 'error' : 'snapshot', id: `quota-feedback-${a.id}`, tabindex: '-1', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' },
      el('p', {}, feedback), commonObservation && stamp(L('Display observed: ', '顯示值觀察時間：'), observedAt(rows[0]), { 'data-quota-observed': '' })),
    el('div', { class: 'quota-controls' }, btn([icon('refresh'), pending ? L('Refreshing…', '更新中…') : L('Refresh quota', '更新額度')], () => refreshAccountQuota(a), { 'data-action': 'refresh-quota', 'data-id': a.id, disabled: pending || Boolean(blocked), 'aria-label': L('Refresh quota for ', '更新額度：') + accountDisplayName(a) }), el('span', { class: 'help', 'data-quota-block-reason': '' }, blocked || L('Read-only · this account only', '唯讀 · 只限此帳戶'))),
    accountDisclosure('quota', a.id, L('Source, timing & limit details', '來源、時間與用量說明'), el('div', { class: 'disclosure-body' },
      el('p', {}, L('Verified GetUsageInfo rows show used percentages and usage-window refresh times. A window refresh is not a guarantee that all quota refills to maximum. Unidentified rows keep unspecified meanings. Next refill is not necessarily a full reset. No remaining balance is inferred.', '已核實的 GetUsageInfo 資料列會顯示已用百分比及用量視窗更新時間。視窗更新不保證所有配額補滿；來源未核實的資料列仍保留未指明含義。下次補充也不一定等於完整重置，亦不會推算剩餘額度。')),
      el('p', {}, L('Missing values stay unknown. Refresh only queries this account; no model response is generated.', '未提供的數值會保持未知。更新只查詢此帳戶，不會生成模型回應。')),
      stamp(L('Last attempt: ', '上次查詢：'), q.lastAttemptAt), el('span', { class: 'quota-time' }, L('Source: ', '來源：') + (q.source || 'unknown')),
      !refills.length && !budgets.some(b => b.refillAt) && !rows.some(r => r.providerTimestamp) && el('p', {}, L('Refill / reset time not supplied', '未提供補充／重置時間')),
      refills.map(r => el('div', {}, stamp(L('Next refill: ', '下次補充：'), r.refillAt), (r.action != null || r.featureMode != null) && mono(`action ${r.action ?? '—'} · feature ${r.featureMode ?? '—'}`))),
      rows.filter(r => r.helpItems?.length).map(r => el('div', {}, el('strong', {}, r.helpTitle || r.label), r.helpItems.map(h => el('p', {}, el('strong', {}, h.label + ': '), h.description)))))));
}
async function refreshAccountQuota(account) {
  if (quotaPending.has(account.id)) return;
  if (DEMO) { toast(L('Synthetic preview only. No Google request sent.', '僅為合成預覽，沒有發送 Google 請求。')); return; }
  const epoch = S.epoch, returnFocus = document.activeElement?.dataset.action === 'refresh-quota', inDrawer = Boolean($('account-drawer')?.contains(document.activeElement));
  quotaRefreshErrors.delete(account.id); quotaPending.add(account.id); render();
  try { await api(`/accounts/${encodeURIComponent(account.id)}/quota`, { method: 'POST', data: {} }); if (S.epoch === epoch) await refresh(); }
  catch (error) { if (S.epoch === epoch && S.authenticated) { quotaRefreshErrors.set(account.id, { code: error?.code || '', message: safeError(error) }); await refresh(); } }
  finally {
    quotaPending.delete(account.id); render();
    if (returnFocus && S.epoch === epoch && S.authenticated && S.route === 'accounts' && !$('action-dialog')?.open && (!document.activeElement || document.activeElement === document.body || (inDrawer && document.activeElement === $('account-drawer')) || document.activeElement?.dataset.action === 'refresh-quota')) {
      const drawer = $('account-drawer');
      const target = [...document.querySelectorAll(`[data-action="refresh-quota"][data-id="${CSS.escape(account.id)}"]`)].find(n => inDrawer ? Boolean(drawer?.contains(n)) : !drawer?.contains(n));
      if (target && !target.disabled) { target.focus({ preventScroll: true }); if (inDrawer) ensureVisibleInDrawer(target); }
    }
  }
}
const historyChecks = new Map();
const memoryChecks = new Map();
const conversationStates = new Map();
async function requestConversationCount(id) {
  if (!S.authenticated) return;
  const prev = conversationStates.get(id) || {};
  if (prev.checking || prev.clearing) return;
  const epoch = S.epoch;
  conversationStates.set(id, { ...prev, checking: true, error: '' });
  if (S.selectedAccountId === id) renderAccountDrawer();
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
    if (epoch === S.epoch && S.authenticated && S.selectedAccountId === id) renderAccountDrawer();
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
    if (S.selectedAccountId === a.id) renderAccountDrawer();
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
      if (epoch === S.epoch && S.authenticated && S.selectedAccountId === a.id) renderAccountDrawer();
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
    : L('Explicit models (Neon, Helium, Carbon), Veo video, and YouTube require Gemini History on and run as normal Gemini chats (Veo and YouTube run best-effort cleanup) — use a dedicated Google account. Auto, Search, Image, and Music use temporary chat.', '明確指定模型（Neon、Helium、Carbon）、Veo 影片與 YouTube 需開啟 Gemini 對話記錄並以一般對話執行（Veo 與 YouTube 會自動嘗試清理），建議使用專用 Google 帳戶；Auto、搜尋、圖片與音樂使用臨時對話。', '明确指定模型（Neon、Helium、Carbon）、Veo 视频与 YouTube 需开启 Gemini 对话历史记录并以普通对话运行（Veo 与 YouTube 会自动尝试清理），建议使用专用 Google 账户；Auto、搜索、图片与音乐使用临时对话。');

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

  return el('div', { class: 'privacy-stack' },
    el('section', { class: 'account-subscription', 'data-history': a.id },
      el('div', { class: 'subscription-summary' }, el('strong', {}, L('Gemini chat history', 'Gemini 對話記錄', 'Gemini 对话历史记录')), badge(label, badgeTone, false, { 'data-history-status': '' }),
        btn(L('Check history setting', '查看記錄設定', '查看历史记录设置'), () => requestHistory(a.id), { class: 'compact quiet', 'data-action': 'check-history', 'data-id': a.id, disabled: Boolean(blocked || check?.pending || accountBusy()) }),
        !blocked && typeof enabled === 'boolean' && btn(enabled ? L('Turn off History', '關閉記錄', '关闭记录') : L('Turn on History', '開啟記錄', '开启记录'), () => confirmHistoryChange(a, !enabled), { class: enabled ? 'compact quiet' : 'compact primary', 'data-action': 'toggle-history', 'data-id': a.id, disabled: Boolean(check?.pending || accountBusy() || DEMO) })),
      el('div', { class: 'subscription-meta help', role: 'status' }, blocked || hint,
        el('a', { href: 'https://myactivity.google.com/product/gemini', target: '_blank', rel: 'noopener noreferrer' }, L('Manage on Google', '到 Google 管理對話記錄', '前往 Google 管理历史记录')),
        !blocked && check?.checkedAt && el('time', { datetime: check.checkedAt }, L('Last checked ', '上次查詢：', '上次查询：') + date(check.checkedAt)))),
    el('section', { class: 'account-subscription', 'data-memory': a.id },
      el('div', { class: 'subscription-summary' }, el('strong', {}, L('Gemini Memory (Personal Intelligence)', 'Gemini 記憶（個人化智能）', 'Gemini 记忆（个性化智能）')), badge(mLabel, mTone, false, { 'data-memory-status': '' }),
        btn(L('Check memory', '查看記憶設定', '查看记忆设置'), () => requestMemory(a.id), { class: 'compact quiet', 'data-action': 'check-memory', 'data-id': a.id, disabled: Boolean(blocked || mCheck?.pending || accountBusy()) }),
        !blocked && typeof mEnabled === 'boolean' && btn(mEnabled ? L('Turn off Memory', '關閉記憶', '关闭记忆') : L('Turn on Memory', '開啟記憶', '开启记忆'), () => confirmMemoryChange(a, !mEnabled), { class: mEnabled ? 'compact primary' : 'compact quiet', 'data-action': 'toggle-memory', 'data-id': a.id, disabled: Boolean(mCheck?.pending || accountBusy() || DEMO) })),
      el('div', { class: 'subscription-meta help', role: 'status' }, blocked || mHint,
        !blocked && mCheck?.checkedAt && el('time', { datetime: mCheck.checkedAt }, L('Last checked ', '上次查詢：', '上次查询：') + date(mCheck.checkedAt)))));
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
// Only an authenticated, visible Accounts page schedules read-only status checks.
let statusScan = null, historyBatch = null, memoryBatch = null;
const statusChecked = new Map();
const canManageStatus = a => a.enabled && a.authenticationStatus === 'signed_in' && a.routingAllowed !== false;
const activeAccount = id => S.accounts?.find(a => a.id === id && canManageStatus(a));
const accountBusy = () => Boolean(statusScan || historyBatch?.busy || memoryBatch?.busy);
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
function memoryPanel() {
  const { on, off, total, unknown } = memoryGroups();
  const risk = on.length > 0 ? 'on' : total > 0 && off === total ? 'clear' : 'unknown';
  const summary = memoryBatch?.busy
    ? L(`Turning off Memory… ${memoryBatch.done}/${memoryBatch.total}`, `正在關閉記憶… ${memoryBatch.done}/${memoryBatch.total}`, `正在关闭记忆… ${memoryBatch.done}/${memoryBatch.total}`)
    : memoryBatch?.summary
      ? memoryBatch.summary
      : statusScan
        ? L(`Checking account status… ${statusScan.total - statusScan.waiting.size}/${statusScan.total}`, `正在查詢帳戶狀態… ${statusScan.total - statusScan.waiting.size}/${statusScan.total}`, `正在查询账户状态… ${statusScan.total - statusScan.waiting.size}/${statusScan.total}`)
        : on.length > 0
          ? L(`${on.length} account(s) have Memory ON · ${off} off · ${unknown} unchecked`, `${on.length} 個帳戶已開啟記憶 · ${off} 個已關閉 · ${unknown} 個未確認`, `${on.length} 个账号已开启记忆 · ${off} 个已关闭 · ${unknown} 个未确认`)
          : L(`${off} / ${total} accounts confirmed Memory OFF · ${unknown} unchecked`, `${off} / ${total} 個帳戶已確認關閉記憶 · ${unknown} 個未確認`, `${off} / ${total} 个账号已确认关闭记忆 · ${unknown} 个未确认`);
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
      btn(L('Turn off Memory for all', '一鍵關閉全部記憶', '一键关闭全部记忆') + ' (' + on.length + ')', () => confirmMemoryBatch(on), { id: 'disable-all-memory', class: 'primary', disabled: DEMO || accountBusy() || !on.length })));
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
  memoryBatch = job; paintStatus();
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
  const eligible = canManageStatus(a), h = eligible ? historyChecks.get(a.id) : null, m = eligible ? memoryChecks.get(a.id) : null;
  const sub = a.subscription;
  const plan = sub?.source === 'official' && sub.status === 'ok' ? subscriptionLabel(sub) : null;
  const checkingH = h?.pending || statusScan?.waiting.has(a.id);
  const checkingM = m?.pending || statusScan?.waiting.has(a.id);
  const history = !eligible ? L('Skipped', '略過', '跳过') : checkingH ? L('Checking…', '查詢中…', '查询中…')
    : h?.enabled === false ? L('Off', '已關閉', '已关闭') : h?.enabled === true ? L('On', '已開啟', '已开启')
    : h?.unconfirmed ? L('Unverified', '未確認', '未确认') : h?.throttled ? L('Wait 30s', '稍後重試', '稍后重试') : h?.failed ? L('Failed', '查詢失敗', '查询失败') : h?.checkedAt ? t('unknown') : L('Check', '查詢', '查询');
  const historyLabel = L('History: ', '記錄：', '历史：') + history;
  const historyDetail = h?.errorCode ? ` (${h.errorCode}${h.errorStatus ? ` · HTTP ${h.errorStatus}` : ''})` : '';
  const memory = !eligible ? L('Skipped', '略過', '跳过') : checkingM ? L('Checking…', '查詢中…', '查询中…')
    : m?.enabled === false ? L('Off', '已關閉', '已关闭') : m?.enabled === true ? L('On', '已開啟', '已开启')
    : m?.unconfirmed ? L('Unverified', '未確認', '未确认') : m?.throttled ? L('Wait 30s', '稍後重試', '稍后重试') : m?.failed ? L('Failed', '查詢失敗', '查询失败') : m?.checkedAt ? t('unknown') : L('Check', '查詢', '查询');
  const memoryLabel = L('Memory: ', '記憶：', '记忆：') + memory;
  const memoryDetail = m?.errorCode ? ` (${m.errorCode}${m.errorStatus ? ` · HTTP ${m.errorStatus}` : ''})` : '';
  return el('span', { class: 'account-status-strip', 'data-status-strip': a.id },
    el('span', { class: 'plan-pill' }, plan || (checkingH ? L('Checking plan…', '查詢訂閱中…', '查询订阅中…') : L('Plan unknown', '訂閱未確認', '订阅未确认'))),
    btn(historyLabel, () => requestHistory(a.id), {
      class: 'history-chip', 'data-history-state': h?.enabled === true ? 'on' : h?.enabled === false ? 'off' : 'unknown',
      'data-action': 'row-history', 'data-id': a.id, disabled: !eligible || Boolean(checkingH || accountBusy() || DEMO),
      title: (h?.checkedAt ? L('Last checked: ', '上次查詢：', '上次查询：') + date(h.checkedAt) : historyLabel) + historyDetail,
    }),
    (m && (typeof m.enabled === 'boolean' || m.pending || m.failed || m.throttled || m.unconfirmed || m.checkedAt)) && btn(memoryLabel, () => requestMemory(a.id), {
      class: 'memory-chip', 'data-memory-state': m?.enabled === false ? 'off' : m?.enabled === true ? 'on' : 'unknown',
      'data-action': 'row-memory', 'data-id': a.id, disabled: !eligible || Boolean(checkingM || accountBusy() || DEMO),
      title: (m?.checkedAt ? L('Last checked: ', '上次查詢：', '上次查询：') + date(m.checkedAt) : memoryLabel) + memoryDetail,
    }));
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
  if (S.selectedAccountId && (!id || S.selectedAccountId === id)) renderAccountDrawer();
  restoreFocus(saved); keepDrawerFocus(saved);
}
async function requestHistory(id, enabled, batch = false) {
  if (DEMO || !S.authenticated || (!batch && accountBusy())) return false;
  const previous = historyChecks.get(id);
  if (previous?.pending) return false;
  const write = typeof enabled === 'boolean';
  const epoch = S.epoch, check = { pending: true };
  if (!batch) historyBatch = null;
  historyChecks.set(id, check);
  if (!batch) paintStatus(id);
  try {
    const options = write ? { method: 'PATCH', data: { enabled, confirmed: true } } : { method: 'POST', data: {} };
    const { history: result } = await api('/accounts/' + encodeURIComponent(id) + '/history', options);
    if (write && result?.enabled !== enabled) throw { code: 'INVALID_RESPONSE' };
    check.enabled = result.enabled;
    check.checkedAt = result.checkedAt;
    if (write && !batch && S.epoch === epoch) toast(enabled ? L('Gemini History turned on and verified.', '已開啟 Gemini 對話記錄並完成驗證。', '已开启 Gemini 对话历史记录并完成验证。') : L('Gemini History turned off and verified.', '已關閉 Gemini 對話記錄並完成驗證。', '已关闭 Gemini 对话历史记录并完成验证。'));
    return true;
  } catch (error) {
    check.throttled = !write && Boolean(error?.code?.endsWith('_CHECK_THROTTLED'));
    if (check.throttled && previous) Object.assign(check, { enabled: previous.enabled, checkedAt: previous.checkedAt });
    check.errorCode = error?.code || '';
    check.errorStatus = error?.status || null;
    check.unconfirmed = write;
    check.failed = true;
    return false;
  } finally {
    check.pending = false;
    if (!batch && S.epoch === epoch && S.authenticated) paintStatus(id);
  }
}
async function requestMemory(id, enabled, batch = false) {
  if (DEMO || !S.authenticated || (!batch && accountBusy())) return false;
  const previous = memoryChecks.get(id);
  if (previous?.pending) return false;
  const write = typeof enabled === 'boolean';
  const epoch = S.epoch, check = { pending: true };
  if (!batch) memoryBatch = null;
  memoryChecks.set(id, check);
  if (!batch) paintStatus(id);
  try {
    const options = write ? { method: 'PATCH', data: { enabled, confirmed: true } } : { method: 'POST', data: {} };
    const { memory: result } = await api('/accounts/' + encodeURIComponent(id) + '/memory', options);
    if (write && result?.enabled !== enabled) throw { code: 'INVALID_RESPONSE' };
    check.enabled = result.enabled;
    check.checkedAt = result.checkedAt;
    if (write && !batch && S.epoch === epoch) toast(enabled ? L('Gemini Memory turned on.', '已開啟 Gemini 記憶。', '已开启 Gemini 记忆。') : L('Gemini Memory turned off and verified.', '已關閉 Gemini 記憶並完成驗證。', '已关闭 Gemini 记忆并完成验证。'));
    return true;
  } catch (error) {
    check.throttled = !write && Boolean(error?.code?.endsWith('_CHECK_THROTTLED'));
    if (check.throttled && previous) Object.assign(check, { enabled: previous.enabled, checkedAt: previous.checkedAt });
    check.errorCode = error?.code || '';
    check.errorStatus = error?.status || null;
    check.unconfirmed = write;
    check.failed = true;
    return false;
  } finally {
    check.pending = false;
    if (!batch && S.epoch === epoch && S.authenticated) paintStatus(id);
  }
}
async function eachAccount(ids, work) {
  let next = 0;
  async function worker() { while (next < ids.length) await work(ids[next++]); }
  await Promise.all([worker(), worker()]);
}
async function scanAccountStatus(trigger) {
  if (DEMO || accountBusy() || S.route !== 'accounts' || !S.authenticated || document.hidden) return;
  const manual = trigger === 'manual';
  const due = (S.accounts || []).filter(a => canManageStatus(a) && !historyChecks.get(a.id)?.pending && !memoryChecks.get(a.id)?.pending &&
    (manual || Date.now() - (statusChecked.get(a.id) ?? -Infinity) >= 300000));
  if (!due.length) return;
  const job = { waiting: new Set(due.map(a => a.id)), total: due.length };
  statusScan = job; historyBatch = null; memoryBatch = null; paintStatus();
  const current = () => statusScan === job && S.authenticated && S.route === 'accounts' && !document.hidden && (manual || S.auto);
  try {
    await eachAccount([...job.waiting], async id => {
      const account = activeAccount(id);
      if (!current() || !account) return;
      await requestHistory(id, undefined, true);
      if (!current()) return;
      await requestMemory(id, undefined, true);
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
          if (statusScan === job && e.code !== 'SUBSCRIPTION_REFRESH_THROTTLED') subscriptionRefreshErrors.set(id, {code:e.code, message:safeError(e)});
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
          card?.querySelector('.model-chips')?.replaceWith(accountModelChips(a));
        }
        $('pool-pulse')?.replaceWith(poolPulseGrid());
      }
    }
  } catch (error) { if (statusScan === job) toast(safeError(error)); }
  finally { if (statusScan === job) { statusScan = null; paintStatus(); } }
}
const subscriptionPending = new Set(), subscriptionRefreshErrors = new Map();
const subscriptionTierLabel = tier => ({ free: L('Free', '免費'), plus: 'Google AI Plus', pro: 'Google AI Pro', ultra: 'Google AI Ultra', ultra_neon: L('Google AI Ultra · Neon tier', 'Google AI Ultra · Neon 層級') }[tier] || t('unknown'));
function subscriptionLabel(s) {
  const tier = subscriptionTierLabel(s.tier);
  if (s.status !== 'ok') return tier;
  if (s.promo === 'jio') return `${tier} · Jio`;
  if (s.promo === 'student') return `${tier} · ${L('Student', '學生優惠', '学生优惠')}`;
  return tier;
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
  subscriptionRefreshErrors.delete(account.id); subscriptionPending.add(account.id); render();
  try { await api(`/accounts/${encodeURIComponent(account.id)}/subscription`, { method: 'POST', data: {} }); if (S.epoch === epoch) await refresh(); }
  catch (error) { if (S.epoch === epoch && S.authenticated) { subscriptionRefreshErrors.set(account.id, { code: error?.code || '', message: safeError(error) }); await refresh(); } }
  finally {
    subscriptionPending.delete(account.id); render();
    if (returnFocus && S.epoch === epoch && S.authenticated && S.route === 'accounts' && !$('action-dialog')?.open && (!document.activeElement || document.activeElement === document.body || (inDrawer && document.activeElement === $('account-drawer')) || document.activeElement?.dataset.action === 'refresh-subscription')) {
      const drawer = $('account-drawer');
      const target = [...document.querySelectorAll(`[data-action="refresh-subscription"][data-id="${CSS.escape(account.id)}"]`)].find(n => inDrawer ? Boolean(drawer?.contains(n)) : !drawer?.contains(n));
      if (target && !target.disabled) { target.focus({ preventScroll: true }); if (inDrawer) ensureVisibleInDrawer(target); }
    }
  }
}
function accountIdentity(a) { return el('div', { class: 'account-name' }, el('span', { class: 'avatar', 'aria-hidden': true }, (a.label || a.id || '?').slice(0, 2).toUpperCase()), el('div', {}, el('strong', {}, a.label || a.id), el('span', { class: 'subline mono' }, a.id))); }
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
  if (!accounts.length) { title = L('Connect your first account', '連接第一個帳戶'); note = L('Sign in with Google, then create a separate key for your client. No generation starts automatically.', '先使用 Google 登入，再為客戶端建立獨立金鑰。不會自動開始生成。'); action = signInControls(); }
  else if (!signedIn) { title = L('Review account access', '檢查帳戶存取'); note = L('No enabled, signed-in account is reported. Review the account evidence before connecting a client.', '未回報已啟用並登入的帳戶。請先檢查帳戶證據。'); action = link('accounts', L('Review accounts', '檢查帳戶'), { class: 'button primary' }); }
  else if (keyCount === null || keyCount === 0) { title = L('Create a key for your client', '為客戶端建立金鑰'); note = L('Account sign-in is recorded. A caller key is separate from your admin session and Google credentials.', '已記錄帳戶登入。呼叫端金鑰與管理員登入階段及 Google 憑證分開。'); action = link('keys', L('Create an API key', '建立 API 金鑰'), { class: 'button primary' }); }
  else if (!S.configCopied) { title = L('Connect your client', '設定客戶端連線'); note = L('Copy a supported example with the actual base URL. Supply your key through an environment variable.', '複製包含實際 Base URL 的支援範例，並透過環境變數提供金鑰。'); action = link('models', L('Open client setup', '開啟客戶端設定'), { class: 'button primary', id: 'connect-client' }); }
  else if (!success) { title = L('Make your first normal request', '發出第一個正常請求'); note = L('The example was copied in this view; no successful caller response is observed in this process sample yet. Run it in your client, then refresh here.', '本次畫面已複製範例；目前程序樣本尚未觀察到成功呼叫端回應。請在客戶端執行，再重新整理此頁。'); action = link('models', L('Review client configuration', '檢查客戶端設定'), { class: 'button primary' }); }
  else if (!inspected) { title = L('Inspect the observed result', '檢視已觀察結果'); note = L('A successful normal request is present in the current sample. Review its metadata; this is not a future availability guarantee.', '目前樣本有成功正常請求。請檢視其中繼資料；這不保證之後的可用性。'); action = btn(L('Inspect request', '檢視請求'), () => inspectRequest(requestMetadata(success)), { class: 'primary' }); }
  else { title = L('Your next operation, without the noise', '專注下一項操作'); note = L('Review current routing and failures below. Observations are historical evidence, not a live upstream health probe.', '在下方檢查目前路由及失敗紀錄。觀察屬歷史證據，並非即時上游健康探測。'); action = link('requests', L('Explore requests', '檢視請求紀錄'), { class: 'button primary' }); }
  return el('section', { class: 'panel setup-journey', id: 'setup-journey' }, el('div', { class: 'journey-main' }, el('div', {}, el('p', { class: 'eyebrow' }, L('NEXT SAFE STEP', '下一步')), el('h2', {}, title), el('p', {}, note)), action), fold('setup-progress', L('Connection journey & evidence', '接入流程與證據'), el('ol', { class: 'journey-steps' }, steps.map(([label, done, detail]) => el('li', { 'data-observed': String(done) }, el('span', { class: 'journey-marker', 'aria-hidden': 'true' }, done ? '✓' : '—'), el('div', {}, el('strong', {}, label), el('p', {}, detail)), badge(done ? L('Observed', '已觀察') : L('Not observed here', '本畫面未觀察'), done ? 'teal' : ''))))));
}
const TELEMETRY_ERROR_CATEGORIES = ['quota', 'auth', 'precondition', 'transient', 'soft_error', 'protocol', 'other'];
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
          el('div', { class: 'telemetry-stat' }, el('dt', {}, L('Requests', '請求')), el('dd', { class: 'number' }, num(reqs))),
          el('div', { class: 'telemetry-stat' }, el('dt', {}, L('Output bytes', '輸出大小')), el('dd', { class: 'number mono' }, formatBytes(s.outputBytes ?? 0))),
          el('div', { class: 'telemetry-stat' }, el('dt', {}, L('Retries', '重試')), el('dd', { class: 'number' }, num(s.retries ?? 0))),
          el('div', { class: 'telemetry-stat' }, el('dt', {}, L('Soft errors', '軟錯誤')), el('dd', { class: 'number' }, num(s.softErrors ?? 0))),
          el('div', { class: 'telemetry-stat' }, el('dt', {}, L('Quota errors', '配額錯誤')), el('dd', { class: 'number' }, num(s.quotaErrors ?? 0))),
          el('div', { class: 'telemetry-stat' }, el('dt', {}, L('Failures', '失敗')), el('dd', { class: 'number' }, num(fail)))),
        telemetryErrorChips(s));
    }))),
    badge(L('Zero prompt logging', '零提示詞日誌'), 'teal'),
    { id: 'overview-model-telemetry' },
  );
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
function overviewPage() {
  const o = S.overview, m = o.metrics, accounts = S.accounts || o.accounts, routing = localRoutingState(), evidence = modelEvidence(accounts);
  const samples = o.requests.some(r => finite(r.durationMs));
  const count = category => accounts.filter(a => accountAttentionReasons(a).some(r => r.category === category)).length;
  const attention = (label, category, tone) => btn([el('span', {}, label), el('strong', { class: 'number' }, num(count(category)))], () => { S.accountCategory = category; S.accountAttention = category === 'action'; S.accountStatus = ''; S.accountQuickFilter = ''; goto('accounts'); }, { class: `attention-tile ${tone}`, 'data-overview-category': category });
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
function upstreamErrorView(evidence, status) {
  if (!evidence || (evidence.upstreamHttpStatus == null && evidence.grpcStatus == null && evidence.http2ResetCode == null && evidence.http2GoawayCode == null && !evidence.upstreamMessage)) return null;
  const http2SessionGoaway = Number.isSafeInteger(evidence.http2GoawayCode);
  return el('div', { class: 'form-stack', 'data-upstream-error': '' },
    el('div', { class: 'row' }, mono(`Gateway HTTP ${status ?? '—'} · Google HTTP ${evidence.upstreamHttpStatus ?? '—'} · gRPC ${evidence.grpcStatus ?? '—'}`)),
    (Number.isSafeInteger(evidence.http2ResetCode) || http2SessionGoaway) && el('div', { class: 'row', 'data-http2-reset': '' }, mono(http2SessionGoaway ? `HTTP/2 GOAWAY ${evidence.http2GoawayCode}` : `HTTP/2 RST_STREAM ${evidence.http2ResetCode}`), el('span', { class: 'help' }, http2SessionGoaway ? L('Session-level GOAWAY, not a stream reset or gRPC status.', '連線層級 GOAWAY，並非串流重設或 gRPC 狀態。') : L('Transport reset code, not gRPC status.', '傳輸重設碼，並非 gRPC 狀態。'))),
    definition([[L('Native completion flag (not task completion)', '原生完成標記（並非任務完成）'), typeof evidence.modelCompleted === 'boolean' ? String(evidence.modelCompleted) : L('Not supplied', '未提供')], [L('Resolved native mode', '實際原生模式'), evidence.observedMode ?? L('Not supplied', '未提供')], [L('Resolved thinking level', '實際 Thinking level'), evidence.observedThinking ?? L('Not supplied', '未提供')], ...(Number.isSafeInteger(evidence.nativeCompletenessState) ? [[L('Model field19 (raw enum)', '模型欄位19（原始 enum）'), evidence.nativeCompletenessState]] : []), ...(Number.isSafeInteger(evidence.pingSentCount) ? [[L('Keepalive PING sent', '已發送 keepalive PING'), `${evidence.pingSentCount} · ${L('last DATA', '最後 DATA')} ${Math.round((evidence.lastApplicationDataAgoMs ?? 0) / 1000)}s ${L('ago', '前')} · ${Math.round((evidence.transportElapsedMs ?? 0) / 1000)}s ${L('elapsed', '已用')}`]] : []), ...(['session', 'stream', 'connection'].includes(evidence.http2FailureScope) ? [[L('HTTP/2 failure scope', 'HTTP/2 失敗範圍'), evidence.http2FailureScope + (evidence.http2GoawayReason ? ' · ' + evidence.http2GoawayReason : '')]] : [])]),
    evidence.outputFailureSource === 'exact_text_signature' && notice(L('Gateway output check: known whole-answer error text. This is a gateway text-signature rule, not a Google error status.', '閘道輸出檢查：已知整段錯誤正文。呢個係閘道文字簽名規則，並非 Google 錯誤狀態。'), 'amber', { 'data-output-failure-source': evidence.outputFailureSource }),
    (Number(status) >= 400 || evidence.upstreamMessage) && el('strong', {}, L('Google error message (original)', 'Google 錯誤原文')),
    (Number(status) >= 400 || evidence.upstreamMessage) ? el('pre', { tabindex: '0', 'data-upstream-message': '', style: 'white-space:pre-wrap;overflow-wrap:anywhere;max-width:40rem' }, evidence.upstreamMessage || L('Google did not return an error message.', 'Google 未回傳錯誤文字。')) : el('p', { class: 'help', 'data-native-verification': '' }, L('Native protocol verification recorded. This does not certify that the requested task was completed.', '已記錄原生協議驗證，並不證明請求的任務已完成。')));
}
const modelTests = new Map();
async function testAccountModel(a, model) {
  const key = `${a.id}:${model}`;
  if (modelTests.get(key)?.status === 'busy') return;
  const epoch = S.epoch;
  const active = document.activeElement;
  const returnFocus = active?.dataset?.action === 'test-model' && active?.dataset?.id === a.id && active?.dataset?.model === model;
  const inDrawer = Boolean($('account-drawer')?.contains(active));
  modelTests.set(key, { status: 'busy' }); updateContent();
  try {
    if (a.routingAllowed === false) throw { code: 'ACCOUNT_ROUTING_EXCLUDED' };
    const result = DEMO ? { model, choices: [{ message: { content: 'Synthetic OK' } }] } : await api(`/accounts/${encodeURIComponent(a.id)}/test`, { method: 'POST', data: { model } });
    if (result.model !== model || typeof result.choices?.[0]?.message?.content !== 'string' || !result.choices[0].message.content.trim()) throw { code: 'INVALID_RESPONSE' };
    if (epoch !== S.epoch || !S.authenticated) return;
    modelTests.set(key, { status: 'ok', at: Date.now() });
  } catch (error) { if (epoch !== S.epoch || !S.authenticated) return; modelTests.set(key, { status: 'fail', at: Date.now(), error: /^[A-Z0-9_]{1,64}$/.test(error?.code || '') ? error.code : 'REQUEST_FAILED' }); }
  updateContent();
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
  updateContent();
  $('account-search')?.focus({ preventScroll: true });
}
function filteredAccounts(all = S.accounts || []) {
  return all.filter(a => `${a.id} ${a.label || ''}`.toLowerCase().includes(S.accountQuery.toLowerCase()) && (!S.accountStatus || (S.accountStatus === 'disabled' ? !a.enabled : S.accountStatus === 'ready' ? a.enabled : S.accountStatus === 'login_required' ? accountNeedsSignIn(a) : a.enabled && a.status === S.accountStatus)) && (!S.accountQuickFilter || (S.accountQuickFilter === 'ready' ? accountRoutingEligible(a) : accountHasAttention(a))) && (!S.accountCategory || accountAttentionReasons(a).some(r => r.category === S.accountCategory)));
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
function relativeTime(value) {
  if (!value) return '—';
  const diff = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 1000));
  if (!Number.isFinite(diff)) return '—';
  if (diff < 60) return L(`${diff}s ago`, `${diff} 秒前`);
  if (diff < 3600) return L(`${Math.floor(diff / 60)}m ago`, `${Math.floor(diff / 60)} 分鐘前`);
  if (diff < 86400) return L(`${Math.floor(diff / 3600)}h ago`, `${Math.floor(diff / 3600)} 小時前`);
  return L(`${Math.floor(diff / 86400)}d ago`, `${Math.floor(diff / 86400)} 天前`);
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
    const q = a.quota || {};
    const matches = (q.usageRows || []).filter(r => quotaRowIdentity(r) === 'current');
    if (matches.length === 1) {
      const row = matches[0];
      if (q.source === 'official' && q.provider === 'google-robin' && row.percentMeaning === 'used' && finite(row.providerPercent)) {
        usages.push(Math.max(0, Math.min(100, row.providerPercent)));
      }
      if (row.providerTimestamp && row.timestampMeaning === 'window_refresh') {
        const ts = Date.parse(row.providerTimestamp);
        if (Number.isFinite(ts) && (!nextRefresh || ts < nextRefresh)) nextRefresh = ts;
      }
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
  const proCount = all.filter(a => a.subscription?.source === 'official' && ['pro', 'ultra', 'ultra_neon'].includes(a.subscription?.tier)).length;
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
            btn(L('Inspect', '檢視'), () => inspectRequest(r), { class: 'compact quiet' })));
      })) : body(empty(L('No requests yet', '尚未有請求'), L('Run a request from your client or Playground to observe gateway traffic.', '從客戶端或測試頁發送請求後，流量中繼資料會顯示於此。')))),
    el('div', { class: 'panel' },
      el('div', { class: 'panel-head' },
        el('div', {}, el('h2', {}, L('Quick Connect & Keys', '快速接入與金鑰')), el('p', {}, L('Supply GEMINI_GATEWAY_KEY via environment variable.', '請透過環境變數提供 GEMINI_GATEWAY_KEY。'))),
        el('div', { class: 'actions' }, btn([icon('plus'), L('New key', '建立金鑰')], createKey, { class: 'compact primary' }), link('keys', L('Keys →', '金鑰 →'), { class: 'button compact quiet' }))),
      el('div', { class: 'connect-body' },
        el('div', { class: 'key-mini-row' },
          el('div', {}, el('strong', {}, L('Client API Keys', '客戶端 API 金鑰')), el('span', { class: 'muted', style: 'margin-left:8px' }, L(`${keyCount} active`, `${keyCount} 個有效`))),
          link('keys', L('Manage / Reveal →', '管理／顯示 →'), { class: 'button compact' })),
        el('div', { class: 'row' },
          el('span', { class: 'muted', style: 'font-size:11.5px;font-weight:560' }, L('Recommended Dual-Model Preset:', '推薦雙模型配置預設：', '推荐双模型配置预设：')),
          el('div', { class: 'preset-tabs', role: 'group', 'aria-label': L('Client preset', '客戶端預設', '客户端预设') },
            [['codex', 'Codex CLI'], ['cline', 'Cline / Roo'], ['mcp', 'MCP'], ['curl', 'cURL']].map(([key, label]) => btn(label, () => { S.preset = key; updateContent(); }, { class: 'preset-tab', 'data-preset': key, 'aria-pressed': String(S.preset === key) })))),
        S.preset === 'mcp' && !mcpEndpointEnabled() && el('p', { class: 'help' }, badge(L('MCP disabled', 'MCP 已停用'), 'amber'), ' ', L('Enable POST /mcp in ', '請先於設定啟用 POST /mcp：'), link('settings', L('Settings →', '設定 →'))),
        el('pre', { class: 'deck-snippet', tabindex: '0', 'aria-label': L('Quick connect configuration', '快速接入設定') }, presetSnippetText()),
        el('div', { class: 'row' },
          btn([icon('copy'), L('Copy preset', '複製配置')], () => copy(presetSnippetText()), { class: 'compact' }),
          link('models', L('Full client setup →', '完整客戶端設定 →'), { class: 'button compact quiet' })))));
}
function setBackgroundInert(inert) {
  for (const id of ['app', 'skip-link']) {
    const node = $(id);
    if (node) node.inert = Boolean(inert);
  }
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
  if (S.route !== 'accounts' || !(S.accounts || []).some(a => a.id === id)) return;
  const captured = !S.selectedAccountId ? captureFocus() : null;
  S.drawerReturnFocus = captured && !captured.inDrawer
    ? captured
    : { selector: `[data-action="open-drawer"][data-id="${CSS.escape(id)}"]`, inDrawer: false };
  S.selectedAccountId = id;
  S.pendingAccountLookup = '';
  S.pendingRouteFocus = false;
  S.deepLink = { ...S.deepLink, account: id, model: '' };
  syncAccountRouteHash(id);
  updateContent();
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
        const fallback = document.querySelector(`[data-action="open-drawer"][data-id="${CSS.escape(closedId)}"]`)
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
  const plan = a.subscription?.source === 'official' && a.subscription?.tier && a.subscription.tier !== 'unknown' ? subscriptionLabel(a.subscription) : '';
  const routingLabel = accountRoutingLabel(a);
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
        el('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' }, el('h2', { id: 'drawer-title', style: 'margin:0;font-size:15.5px' }, accountDisplayName(a)), plan && el('span', { class: 'plan-pill' }, plan), accountStatus(a)),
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
    updateContent();
  };
  const activePill = S.accountQuickFilter || (!S.accountStatus && !S.accountCategory && !S.accountAttention ? 'all' : '');
  return el('div', { class: 'filter-pills', id: 'account-quick-filters', role: 'group', 'aria-label': L('Quick account filters', '快速帳戶篩選') },
    btn(`${L('All', '全部')} (${all.length})`, () => setQuickFilter('all'), { id: 'quick-filter-all', class: `filter-pill${activePill === 'all' ? ' active' : ''}`, 'aria-pressed': String(activePill === 'all') }),
    btn(`${L('Ready', '就緒')} (${readyCount})`, () => setQuickFilter('ready'), { id: 'quick-filter-ready', class: `filter-pill${activePill === 'ready' ? ' active' : ''}`, 'aria-pressed': String(activePill === 'ready') }),
    btn(`${L('Attention', '需關注')} (${attnCount})`, () => setQuickFilter('attention'), { id: 'quick-filter-attention', class: `filter-pill${activePill === 'attention' ? ' active' : ''}`, 'aria-pressed': String(activePill === 'attention') }));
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
        el('label', { class: 'search' }, L('Search accounts', '搜尋帳戶'), el('span', { class: 'search-input-wrap' }, icon('search'), el('input', { id: 'account-search', type: 'search', value: S.accountQuery, placeholder: L('Name or email', '名稱或電郵'), onInput: event => { S.accountQuery = event.target.value; $('accounts-results').replaceChildren(accountResults()); } }))),
        quickFilterPills(),
        el('label', {}, t('status'), select('account-status', [['', L('All accounts', '全部帳戶')], ['ready', L('Enabled', '已啟用')], ['disabled', t('disabled')], ['login_required', L('Sign-in needed', '需要登入')]], S.accountStatus, value => { S.accountQuickFilter = ''; S.accountStatus = value; updateContent(); })),
        el('label', {}, L('Model for Test', '測試模型'), select('account-test-model', models.map(m => [m, m]), S.testModel, value => { S.testModel = value; $('accounts-results').replaceChildren(accountResults()); })))),
    el('div', { id: 'accounts-results' }, accountResults()),
    bottomDeck()];
}
function accountResults() {
  const all = S.accounts || [], filtered = filteredAccounts(all);
  const categoryChip = S.accountCategory && el('div', { class: 'filter-chips account-category-bar', id: 'account-category-filter', 'data-account-category': S.accountCategory, role: 'region', 'aria-label': L('Active category filter', '生效分類篩選') },
    badge(`${L('Category', '分類')}: ${accountCategoryLabel(S.accountCategory)}`, ({ action: 'rose', pause: 'amber', freshness: 'violet' })[S.accountCategory] || '', true),
    btn(`${L('Clear category filter', '清除分類篩選')} ×`, clearAccountCategory, { id: 'clear-account-category', class: 'compact', 'data-action': 'clear-account-category' }));
  return el('div', { class: 'account-list' }, categoryChip, el('p', { class: 'account-count', role: 'status' }, L(`${filtered.length} of ${all.length} accounts`, `${all.length} 個帳戶中顯示 ${filtered.length} 個`)),
    !filtered.length ? el('div', { class: 'panel' }, empty(all.length ? t('noMatch') : L('No accounts connected', '尚未連接帳戶'), all.length ? L('Try another search or clear filters.', '請嘗試其他搜尋或清除篩選。') : L('Choose Google sign-in to add your first account.', '選擇 Google 登入以新增第一個帳戶。')), all.length > 0 && btn(L('Clear filters', '清除篩選'), () => { S.accountQuery = ''; S.accountStatus = ''; S.accountCategory = ''; S.accountAttention = false; S.accountQuickFilter = ''; updateContent(); }, { id: 'clear-account-filters', class: 'account-clear' })) : filtered.map((a, i) => {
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
    }));
}

function sessionsPage() {
  return [el('div', { class: 'panel' }, el('div', { class: 'filterbar' }, el('label', { class: 'search' }, L('Find session, account or reason', '尋找工作階段、帳戶或原因'), el('input', { id: 'session-search', type: 'search', value: S.sessionQuery, placeholder: L('Filter routing activity…', '篩選路由活動…'), onInput: event => { S.sessionQuery = event.target.value; $('session-results').replaceChildren(sessionResults()); } })))), el('div', { id: 'session-results', class: 'stack', tabindex: '-1' }, sessionResults())];
}
function reasonLabel(reason) { return reason ? (I18N[S.lang] || I18N.en)[reason] || reason : '—'; }
function sessionResults() {
  const query = S.sessionQuery.toLowerCase();
  const sessions = (S.overview.sessions || []).filter(s => `${s.id} ${s.accountId} ${accountName(s.accountId)}`.toLowerCase().includes(query));
  const failovers = (S.overview.failovers || []).filter(f => `${f.sessionId} ${f.from} ${f.to} ${f.reason} ${reasonLabel(f.reason)} ${accountName(f.from)} ${accountName(f.to)}`.toLowerCase().includes(query));
  return el('div', { class: 'stack' }, panel(L('Session routing preferences', '工作階段路由偏好'), L('Account preferences and activity, not session admission locks or conversation content.', '帳戶偏好及活動紀錄，並非 session 拒收鎖，亦不包含對話內容。'), table([L('Session ID', '工作階段識別碼'), t('account'), L('Turns', '輪數'), L('In flight', '執行中'), L('Last used', '上次使用')], sessions.map(s => [mono(s.id), accountName(s.accountId), mono(num(s.turns)), badge(num(s.inFlightCount ?? Number(s.inFlight)), s.inFlight ? 'violet' : ''), date(s.lastUsedAt)]), t('sessions')), badge(num(sessions.length))),
    panel(L('Failover history', '故障轉移紀錄'), L('Recorded account changes, not a claim that interrupted output was replayed.', '已記錄的帳戶變更，不代表已重播中斷的輸出。'), table([t('time'), L('Session', '工作階段'), L('From → to', '來源 → 目標'), L('Reason', '原因')], failovers.map(f => [date(f.at), mono(f.sessionId), el('span', {}, accountName(f.from), el('span', { class: 'muted' }, ' → '), accountName(f.to)), el('div', {}, reasonLabel(f.reason), f.reason && reasonLabel(f.reason) !== f.reason && el('span', { class: 'subline mono' }, f.reason))]), L('Failover history', '故障轉移紀錄')), badge(num(failovers.length), failovers.length ? 'amber' : '')));
}
function requestMetadata(r) {
  const result = {}; // Explicit allowlist: never include messages, URLs, payloads or arbitrary error text.
  for (const key of ['id', 'at', 'path', 'model', 'accountId', 'status', 'durationMs', 'errorCode', 'toolCalls', 'continued', 'prefixCacheStatus', 'prefixCacheBypassReason', 'prefixCacheCommitRejection']) {
    const value = r[key];
    if (['number', 'boolean'].includes(typeof value) || value === null) result[key] = value;
    else if (typeof value === 'string') {
      if (key === 'path') result[key] = ['/v1/models', '/v1/chat/completions', '/v1/responses', '/mcp'].includes(value) ? value : '[other endpoint]';
      else if (key === 'errorCode') result[key] = /^[A-Z0-9_]{1,64}$/.test(value) ? value : '[redacted]';
      else if (key === 'prefixCacheStatus') result[key] = ['hit', 'miss', 'seed', 'bypass', 'fallback', 'disabled'].includes(value) ? value : '[redacted]';
      else if (key === 'prefixCacheBypassReason' || key === 'prefixCacheCommitRejection') result[key] = /^[a-z_]{1,40}$/.test(value) && value !== '__proto__' && value !== 'prototype' && value !== 'constructor' ? value : '[redacted]';
      else result[key] = /https?:|@|Bearer\s|sk-|gsk_/i.test(value) ? '[redacted]' : value.slice(0, 160);
    }
  }
  return result;
}
function filteredRequests() {
  const f = S.filters;
  return (S.overview?.requests || []).map(requestMetadata).filter(r => (!f.query || `${r.id} ${r.path} ${r.model} ${r.accountId} ${r.errorCode || ''}`.toLowerCase().includes(f.query.toLowerCase())) && (!f.status || (f.status === 'errors' ? Number(r.status) >= 400 : Number(r.status) >= 200 && Number(r.status) < 400)) && (!f.model || r.model === f.model) && (!f.account || r.accountId === f.account));
}
function requestsTable(requests) {
  return table([L('Request / time', '請求／時間'), t('model'), t('account'), t('status'), t('latency'), L('Details', '詳細資料')], requests.map(raw => { const r = requestMetadata(raw); return [el('div', {}, mono(r.id), el('span', { class: 'subline' }, date(r.at, true))), el('div', {}, mono(r.model), el('span', { class: 'subline mono' }, r.path)), accountName(r.accountId), el('div', {}, badge(r.status ?? '—', Number(r.status) >= 400 ? 'rose' : Number(r.status) >= 200 && Number(r.status) < 400 ? 'teal' : ''), r.continued === true && el('span', { class: 'subline' }, badge(L('Prefix hit', '前綴命中', '前缀命中'), 'teal')), r.errorCode && el('span', { class: 'subline mono request-error-code' }, r.errorCode)), mono(duration(r.durationMs)), btn(L('Inspect', '檢視'), () => inspectRequest(r), { class: 'compact quiet', 'data-request-id': r.id })]; }), L('Request metadata', '請求中繼資料'));
}
function requestsPage() {
  const f = S.filters, o = S.overview;
  const changed = (key, value) => { f[key] = value; f.page = 1; $('request-results').replaceChildren(requestResults()); };
  return [panel(L('Request explorer', '請求檢視器'), L('Latest returned sample only. Export includes all matching rows, not just this page.', '只顯示最近回傳的樣本。匯出包含所有符合的紀錄，並非只有此頁。'), [el('div', { class: 'filterbar' },
    el('label', { class: 'search' }, L('Search metadata', '搜尋中繼資料'), el('input', { type: 'search', id: 'request-search', value: f.query, placeholder: L('Request ID, path, error…', '請求識別碼、路徑、錯誤…'), onInput: e => changed('query', e.target.value) })),
    el('label', {}, t('status'), select('request-status', [['', L('All outcomes', '所有結果')], ['errors', L('Errors (4xx / 5xx)', '錯誤 (4xx／5xx)')], ['success', L('Success (2xx / 3xx)', '成功 (2xx／3xx)')]], f.status, value => changed('status', value))),
    el('label', {}, t('model'), select('request-model', [['', L('All models', '所有模型')], ...[...new Set([...(o.models || []), ...o.requests.map(r => r.model).filter(Boolean)])].map(m => [m, m])], f.model, value => changed('model', value))),
    el('label', {}, t('account'), select('request-account', [['', L('All accounts', '所有帳戶')], ...(S.accounts || []).map(a => [a.id, a.label || a.id])], f.account, value => changed('account', value)))),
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
  const chips = active.length > 0 && el('div', { class: 'filter-chips', 'aria-label': L('Active filters', '生效篩選') }, active.map(key => btn(`${labels[key]}: ${f[key]} ×`, () => clearRequestFilter(key), { id: `clear-request-${key}`, 'aria-label': L('Clear ', '清除') + labels[key] })), btn(L('Clear all filters', '清除全部篩選'), () => clearRequestFilter(), { id: 'clear-request-filters' }));
  return el('div', {}, chips, rows.length ? requestsTable(rows.slice((f.page - 1) * f.size, f.page * f.size)) : el('div', {}, empty(S.overview.requests.length ? t('noMatch') : L('No requests observed yet', '尚未觀察到請求'), S.overview.requests.length ? L('Clear a filter to see the returned sample.', '清除篩選以查看已回傳樣本。') : L('Run a normal request from your configured client, then refresh. This page does not generate requests.', '請在已設定的客戶端發出正常請求，再重新整理。此頁不會生成請求。')), active.length > 0 && btn(L('Clear filters', '清除篩選'), () => clearRequestFilter(), { class: 'empty-clear' })),
    el('div', { class: 'table-foot' }, el('span', { id: 'request-count', role: 'status' }, L(`${rows.length} matching / ${S.overview.requests.length} returned · page ${f.page} of ${pages}`, `符合 ${rows.length} 筆／已回傳 ${S.overview.requests.length} 筆 · 第 ${f.page}／${pages} 頁`)), el('div', { class: 'actions' }, el('label', { class: 'row' }, L('Rows', '每頁筆數'), select('request-page-size', [10, 25, 50].map(n => [n, n]), f.size, value => { f.size = Number(value); f.page = 1; repaintRequests('request-page-size'); })), btn(t('previous'), () => { f.page--; repaintRequests('request-prev'); }, { id: 'request-prev', disabled: f.page <= 1 }), btn(t('next'), () => { f.page++; repaintRequests('request-next'); }, { id: 'request-next', disabled: f.page >= pages }))));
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
  return el('section', { class: 'recovery-guide', 'data-request-recovery': '' }, el('h3', {}, L('Safe next step', '安全下一步')), el('p', {}, message), btn(label, () => { closeDialog(); goto(route, params); }, { id: 'request-recovery-link' }));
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
  if (await copy(snippet(), L('Example copied. Run it in your client; no connection was tested.', '已複製範例。請在客戶端執行；尚未進行連線測試。'))) { S.configCopied = true; updateContent(); }
}
function modelsPage() {
  const options = modelOptions(); if (!options.some(([m]) => m === S.clientModel)) S.clientModel = options[0]?.[0] || '';
  const base = location.protocol === 'file:' ? '<GATEWAY_ORIGIN>/v1' : `${location.origin}/v1`;
  const mcpUrl = location.protocol === 'file:' ? '<GATEWAY_ORIGIN>/mcp' : `${location.origin}/mcp`;
  const mcpOn = mcpEndpointEnabled();
  const isMcpSnippet = S.snippet === 'mcp-http' || S.snippet === 'mcp-stdio';
  const modelSelect = select('client-model', options.length ? options : [['', L('No models reported', '未有回報模型')]], S.clientModel, value => { S.clientModel = value; $('client-snippet').textContent = snippet(); });
  modelSelect.disabled = !options.length || S.testBusy;
  const snippetHelp = S.snippet === 'mcp-http'
    ? L('Streamable HTTP MCP JSON (Claude Code / Cursor / Windsurf / Cline) · exposes ask_gemini, gemini_search, and gemini_quota via Bearer API keys. VS Code uses top-level "servers" and Codex CLI uses [mcp_servers.gemini_app] TOML; replace ${GEMINI_GATEWAY_KEY} if your client does not expand env vars.', 'Streamable HTTP MCP 嚴格 JSON（適用 Claude Code / Cursor / Windsurf / Cline）· 透過 Bearer API 金鑰提供 ask_gemini、gemini_search 與 gemini_quota。VS Code 須改用頂層 "servers"，Codex CLI 須使用 [mcp_servers.gemini_app] TOML；若客戶端不支援環境變數展開請自行替換。')
    : S.snippet === 'mcp-stdio'
      ? L('stdio MCP bridge (e.g. Claude Desktop) · point args[0] to your local deployed gemini-app2api/bin/gemini-gateway path. Forwards JSON-RPC over stdin/stdout to POST /mcp using GEMINI_GATEWAY_URL + GEMINI_GATEWAY_API_KEY.', 'stdio MCP 橋接（如 Claude Desktop）· 請將 args[0] 改為你本機部署的 gemini-app2api/bin/gemini-gateway 絕對路徑，透過 stdin/stdout 轉發 JSON-RPC 至 POST /mcp。')
      : L('Chat Completions example · requested thinking level 2. The resolved level must be read from the actual response, not assumed.', 'Chat Completions 範例 · 請求 thinking level 2。實際 resolved level 須以真實回應為準，不應假定相同。');
  const clients = panel(L('Client setup', '客戶端設定'), L('Use a caller API key, never your admin password or Google credentials.', '請使用呼叫端 API 金鑰，切勿使用管理員密碼或 Google 憑證。'), body(el('div', { class: 'form-stack' },
    el('div', { class: 'connection-facts' }, el('label', {}, 'Base URL', el('input', { id: 'client-base', value: base, readonly: true })), btn([icon('copy'), L('Copy URL', '複製網址')], () => copy(base), { id: 'copy-client-base' }), el('label', {}, L('Model', '模型'), modelSelect)),
    el('div', { class: 'connection-mcp-row' },
      el('label', {}, L('MCP Endpoint (Streamable HTTP)', 'MCP 端點（Streamable HTTP）'), el('input', { id: 'client-mcp-url', value: mcpUrl, readonly: true })),
      btn([icon('copy'), L('Copy MCP URL', '複製 MCP 網址')], () => copy(mcpUrl), { id: 'copy-client-mcp' }),
      el('div', { class: 'mcp-status-cell' },
        badge(mcpOn ? L('MCP enabled', 'MCP 已啟用') : L('MCP disabled', 'MCP 已停用'), mcpOn ? 'teal' : 'amber', false, { id: 'client-mcp-status' }),
        link('settings', mcpOn ? L('Settings →', '設定 →') : L('Enable in Settings →', '到設定啟用 →'), { class: 'button compact quiet' }))),
    el('p', { class: 'help' }, L('Key environment variable: ', '金鑰環境變數：'), mono('GEMINI_GATEWAY_KEY'), L(' · Supply it privately in your client environment. This console never inserts a key into examples.', ' · 請在客戶端環境私下設定。管理台不會將金鑰加入範例。')),
    el('div', { class: 'segmented', 'aria-label': L('Example language', '範例語言') }, [['curl', 'cURL'], ['python', 'Python'], ['javascript', 'JavaScript'], ['mcp-http', 'MCP (HTTP)'], ['mcp-stdio', 'MCP (stdio)']].map(([key, name]) => btn(name, () => { S.snippet = key; updateContent(); }, { id: `snippet-${key}`, 'aria-pressed': String(S.snippet === key), 'data-snippet': key }))),
    el('p', { class: 'help', id: 'client-snippet-help' }, snippetHelp),
    isMcpSnippet && !mcpOn && notice(L('POST /mcp is currently disabled in Settings. Enable it before connecting an MCP client.', 'POST /mcp 目前已在設定中停用，請先啟用再連接 MCP 客戶端。'), 'amber', { id: 'client-mcp-disabled-notice' }),
    el('pre', { id: 'client-snippet', tabindex: '0', 'aria-label': L('Client connection example', '客戶端連線範例') }, snippet()), el('div', { class: 'row' }, btn([icon('copy'), L('Copy example', '複製範例')], copyClientExample, { id: 'copy-snippet', disabled: !isMcpSnippet && !options.length }), link('keys', L('Manage API keys →', '管理 API 金鑰 →'))),
    el('p', { class: 'help', id: 'client-copy-state', role: 'status' }, S.configCopied ? L('Copied in this view, not verified as connected. Run a normal request, then inspect Requests.', '本次畫面已複製，但未驗證連線。請發出正常請求，再到請求頁檢視。') : L('Examples are not executed here. No model request is sent automatically.', '範例不會在此執行，亦不會自動發送模型請求。')))));
  const catalogue = panel(L('Advertised models', '已提供的模型'), L('Reported IDs, not a live access or quota check.', '已回報識別碼，並非即時存取或配額檢查。'), options.length ? options.map(([m]) => el('div', { class: 'model-row' }, el('h3', {}, m), btn([icon('copy'), L('Copy ID', '複製識別碼')], () => copy(m), { id: `copy-model-${m}`, class: 'quiet' }))) : empty());
  const capabilities = fold('capabilities-details', L('Supported API, prompt tools & limits', '支援 API、提示詞工具與限制'), body(el('div', { class: 'form-stack' }, notice(L('Tool calling uses the disclosed prompt protocol, not native structured function calling. The caller executes tools; this console does not.', '工具呼叫採用已披露的提示詞協議，並非原生結構化函數呼叫。工具由呼叫端執行，本管理台不會執行。')), el('p', {}, L('Chat Completions and Responses support an explicit text, structured-output, and function subset. Ordinary SSE streams incrementally after a 2,048-byte prefix hold, while structured-output and native_search turns buffer until terminal validation. Replay the complete linked history; opaque continuation is unsupported.', 'Chat Completions 及 Responses 支援明確的文字、結構化輸出與函數子集。一般 SSE 會在保留首 2,048 位元組前綴後增量串流；結構化輸出及 native_search 請求則會緩衝至完成終端驗證。每輪須重播完整關聯歷史；不支援不透明續接。')), el('p', {}, L('Token usage reports gateway heuristic estimates (estimated: true), never official Google billing counters. Native search (native_search: true) is a separate explicit opt-in, not OpenAI web_search. Unsupported options fail explicitly.', 'Token 用量回報閘道估算值（estimated: true），並非官方 Google 計費或精確統計。原生搜尋（native_search: true）須獨立明確啟用，並非 OpenAI 內建 web_search 工具。不支援選項會明確報錯。')))), S.capabilitiesOpen, { class: 'panel section-fold' });
  return [clients, fold('model-catalogue', L('Model IDs', '模型識別碼'), catalogue, false, { class: 'panel section-fold' }), capabilities];
}
function playgroundPage() {
  const options = modelOptions();
  if (!options.some(([m]) => m === S.testModel)) S.testModel = options[0]?.[0] || '';
  const modelSelect = select('playground-model', options.length ? options : [['', L('No models reported', '未有回報模型')]], S.testModel, value => { S.testModel = value; });
  modelSelect.disabled = !options.length || S.testBusy;
  const result = S.testResult;
  return [el('div', { class: 'test-layout' },
    panel(L('Request', '請求'), null, body(el('form', { class: 'form-stack', id: 'playground-form', onSubmit: event => { event.preventDefault(); reviewPlayground(); } },
      el('label', {}, t('model'), modelSelect),
      el('label', {}, L('Message', '訊息'), el('textarea', { id: 'playground-prompt', rows: '7', value: S.prompt, disabled: S.testBusy, maxlength: '32000', placeholder: L('e.g. Reply with OK', '例如：請回覆 OK'), onInput: event => { S.prompt = event.target.value; const b = $('playground-review'); if (b) b.disabled = S.testBusy || !S.prompt.trim() || !S.testModel; } })),
      el('p', { class: 'help' }, DEMO ? L('Synthetic demo only; no provider request.', '只限合成示範，不會連接供應商。') : L('Uses the current routing policy and provider quota. Nothing is sent until you confirm.', '使用目前路由政策及供應商配額，確認前不會發送。')),
      el('div', { class: 'actions' }, el('button', { type: 'submit', id: 'playground-review', class: 'primary', disabled: S.testBusy || !S.prompt.trim() || !S.testModel }, icon('playground'), S.testBusy ? L('Sending…', '發送中…') : L('Send request', '發送請求')), S.testBusy && btn(L('Cancel', '取消'), () => S.testController?.abort(), { id: 'playground-cancel' })),
      fold('test-request-details', L('Request details', '請求詳情'), el('p', { class: 'help' }, L(`Admin-session request · thinking_level: ${playgroundThinkingLevel(S.testModel) ?? 'default'} · non-streaming · no tools. Tests the gateway, not an external client API key. Content stays in this page memory, not exports or browser storage.`, `管理員登入階段請求 · thinking_level: ${playgroundThinkingLevel(S.testModel) ?? '預設'} · 非串流 · 不含工具。測試閘道，並非外部客戶端 API 金鑰。內容只留在頁面記憶體，不會加入匯出或瀏覽器儲存。`)))))),
    panel(L('Response', '回應'), null, body(el('div', { class: 'form-stack', 'aria-busy': String(S.testBusy) },
      el('p', { id: 'playground-state', role: 'status', class: 'help' }, S.testBusy ? L('Waiting for a response…', '正在等候回應…') : S.testError ? L('Request did not complete successfully.', '請求未成功完成。') : S.output ? L('Response received.', '已收到回應。') : L('No request sent yet.', '尚未發送請求。')),
      result && el('div', { id: 'playground-result', class: 'test-result' }, badge(S.testError ? L('Failed / canceled', '失敗／已取消') : S.output ? L('Completed', '已完成') : L('Pending', '處理中'), S.testError ? 'rose' : S.output ? 'teal' : ''), mono(result.model), finite(result.status) && mono(`HTTP ${result.status}`), finite(result.durationMs) && mono(duration(result.durationMs)), fold('test-response-details', L('Response details', '回應詳情'), definition([[L('Requested thinking level', '請求 Thinking level'), playgroundThinkingLevel(S.testModel) !== null ? String(playgroundThinkingLevel(S.testModel)) : L('Default (auto)', '預設（auto）')], [L('Resolved thinking level', '實際 Thinking level'), result.thinking ?? L('Not supplied', '未提供')], [L('Resolved native mode', '實際原生模式'), result.mode ?? L('Not supplied', '未提供')], [t('time'), date(result.at)]]))),
      S.testError && notice(S.testError, 'rose', { id: 'playground-error', role: 'alert' }),
      S.output && el('pre', { id: 'playground-output', tabindex: '0', 'aria-label': L('Test response', '測試回應') }, S.output),
      !S.testBusy && (S.output || S.testError) && el('div', { class: 'actions' }, S.output && btn([icon('copy'), L('Copy response', '複製回應')], () => copy(S.output), { id: 'copy-test-response' }), btn(L('Clear result', '清除結果'), () => { S.output = ''; S.testError = ''; S.testResult = null; updateContent(); }, { id: 'clear-test-result' }), link('requests', L('Request history →', '請求紀錄 →')))))))];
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
  if (revealedKeys.has(k.id)) { revealedKeys.delete(k.id); updateContent(); return; }
  if (!S.authenticated) return;
  const epoch = S.epoch, routeEpoch = S.routeEpoch, startRoute = S.route;
  const stale = () => epoch !== S.epoch || routeEpoch !== S.routeEpoch || !S.authenticated || S.route !== startRoute || startRoute !== 'keys' || (Array.isArray(S.keys) && !S.keys.some(item => item.id === k.id && !item.revokedAt));
  try {
    const secret = await fetchKeySecret(k);
    if (stale()) return;
    revealedKeys.set(k.id, secret); updateContent();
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
        btn([icon('copy'), L('Copy key', '複製金鑰')], () => copyApiKey(k), { class: 'compact', 'data-action': 'copy-key', 'data-id': k.id, disabled: k.copyable === false, title: k.copyable === false ? L('Legacy key stored as hash only; create a new key to copy.', '舊版金鑰僅儲存雜湊值；請建立新金鑰以支援複製。') : L('Copy full API key to clipboard', '複製完整 API 金鑰到剪貼簿') }),
        btn(L('Revoke', '撤銷'), () => revokeKey(k), { class: 'compact danger', 'data-action': 'revoke-key', 'data-id': k.id }));
      return [k.label || '—', secretCell, date(k.createdAt), date(k.lastUsedAt), actionCell];
    }), t('keys')) : empty(L('No active API keys', '沒有有效 API 金鑰'), L('Create a separate key for each client so you can copy or revoke it independently.', '為每個客戶端建立獨立金鑰，方便隨時複製或撤銷。')))];
}
const editableSettings = ['timeoutMs', 'maxConcurrent', 'maxRequestImages', 'queueWaitMs', 'queueMaxPending', 'downgradeBackoffRetries', 'prefixCacheEnabled', 'autoDeleteConversations', 'continuation', 'allowRemoteImages', 'mcpEnabled', 'nativeYoutubeEnabled', 'sessionTtlMs', 'maxSessions'];
function readableMilliseconds(value) { return finite(value) && Number.isInteger(value) && value >= 0 ? `${value} ms = ${value / 1000} s = ${value / 60000} min` : L('Enter whole milliseconds.', '請輸入整數毫秒。'); }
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
  return panel(L('Gateway updates', '閘道更新', '网关更新'), L('Installed: ', '目前版本：', '当前版本：') + versionTag(), body(el('div', { class: 'form-stack' },
    el('p', { role: 'status', id: 'update-status' }, status, info?.checkedAt && ' · ' + date(info.checkedAt)),
    el('label', { class: 'check-label' }, el('input', { type: 'checkbox', id: 'auto-version-check', checked: updates.auto, disabled: DEMO, onChange: e => {
      updates.auto = e.target.checked; savePref('gemini_check_updates', String(updates.auto));
      if (updates.auto) maybeAutoRefresh();
    }}), L('Check GitHub daily while this console is open', '開啟管理台期間，每天向 GitHub 檢查一次新版本', '打开管理台期间，每天向 GitHub 检查一次新版本')),
    el('p', { class: 'help' }, L('Checks do not install software or restart the gateway. Wait for active jobs to finish before upgrading.', '只檢查版本，不會自動安裝或重啟。請等所有請求完成後再更新。', '只检查版本，不会自动安装或重启。请等所有请求完成后再更新。')),
    el('div', { class: 'actions' },
      el('a', { class: 'button', target: '_blank', rel: 'noopener noreferrer', href: GITHUB_REPO_URL + '/releases/latest' }, L('Release notes ↗', '版本說明 ↗', '版本说明 ↗')),
      btn(L('Copy Git fetch command', '複製 Git 下載指令', '复制 Git 下载命令'), () => copy('git fetch origin --tags'), { id:'copy-update-git' }),
      btn(L('Copy GHCR pull command', '複製 Docker 映像檔下載指令', '复制 Docker 镜像下载命令'), () => copy('docker pull ghcr.io/shawtim/gemini-app2api:latest'), { id:'copy-update-docker' })))),
    btn(L('Check for updates', '檢查更新', '检查更新'), () => checkVersion(true), { id: 'check-version', disabled: DEMO || updates.busy }), {id: 'software-update'});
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
        if (S.authenticated) updateContent();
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
      el('p', { class: 'help mono', id: 'prefix-cache-summary-stats' }, prefixCacheStatsText(pc)),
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
          el('div', { class: 'form-stack' }, el('strong', {}, accountName(row.accountId)), mono(row.accountId)),
          el('strong', { class: 'number', 'data-prefix-cache-entries': row.accountId }, num(row.entries ?? 0)),
          el('span', { class: 'number', 'data-prefix-cache-available': row.accountId }, num(row.available ?? 0)),
          el('span', { class: 'number', 'data-prefix-cache-leased': row.accountId }, num(row.leased ?? 0)),
          el('span', { class: 'number', 'data-prefix-cache-turns': row.accountId }, num(row.turns ?? 0)),
          btn(L('Clear', '清除', '清除'), () => clearPrefixCache('account', row.accountId), {
            class: 'compact danger',
            'data-action': 'clear-prefix-cache-account',
            'data-id': row.accountId,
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
  const field = (key, { min = '1', max = '2147483647', help = null, validate = null } = {}) => el('label', {}, names[key], el('input', { id: `setting-${key}`, name: key, type: 'number', min, max, step: '1', required: true, value: draft[key] ?? '', disabled: S.settingsBusy, onInput: event => { const parsed = event.target.value === '' ? '' : Number(event.target.value); if (validate) event.target.setCustomValidity(validate(parsed) || ''); changed(key, parsed); } }), key.endsWith('Ms') && el('span', { class: 'help setting-conversion', id: `conversion-${key}` }, readableMilliseconds(draft[key])), help && el('span', { class: 'help' }, help));
  const form = el('form', { id: 'settings-form', class: 'form-stack', onSubmit: event => { event.preventDefault(); saveSettings(); } },
    el('fieldset', {}, el('legend', {}, L('Request limits', '請求限制')), el('div', { class: 'form-grid' }, field('timeoutMs'), field('maxConcurrent'), field('maxRequestImages', { min: '0', max: '256', help: L('Default 24 returns HTTP 413 context-overflow before upstream multimodal stalls so clients auto-compact; pure-text 256K sessions are unaffected. Set 0 for the 256 protocol ceiling.', '預設 24；超出上限即刻回傳 HTTP 413 上下文超限，觸發客戶端自動壓縮並避開上游多圖卡死，純文字 256K 不受影響。設 0 使用 256 協議硬上限。', '默认 24；超出上限立刻返回 HTTP 413 上下文超限，触发客户端自动压缩并避开上游多图卡死，纯文本 256K 不受影响。设 0 使用 256 协议硬上限。') }))),
    el('fieldset', {}, el('legend', {}, L('Traffic shaping & burst queueing', '流量整形與突發排隊', '流量整形与突发排队')), el('div', { class: 'form-grid' },
      field('queueWaitMs', { min: '0', max: '90000', validate: v => (v !== '' && Number.isInteger(v) && v !== 0 && (v < 100 || v > 90000)) ? L('Use 0 (disabled) or 100–90000 ms.', '請填寫 0（關閉）或 100–90000 毫秒。', '请填写 0（关闭）或 100–90000 毫秒。') : '', help: L('Default 0 keeps fail-fast HTTP 429. Set 100–90000 ms (e.g. 15000) to hold burst traffic in a bounded FIFO queue until an account or global slot frees up. Applies immediately on save.', '預設 0 維持即時回傳 HTTP 429。設為 100–90000 毫秒（例如 15000）可將突發請求放入有界 FIFO 佇列等候空位，儲存後即時生效。', '默认 0 保持即时返回 HTTP 429。设为 100–90000 毫秒（例如 15000）可将突发请求放入有界 FIFO 队列等待空位，保存后立即生效。') }),
      field('queueMaxPending', { min: '1', max: '32', help: L('Maximum queued requests when burst queueing is enabled (1–32, default 16; also capped at 16 MiB queued payload and 96 active+queued sockets).', '啟用排隊時最多等候請求數（1–32，預設 16；同時受 16 MiB 排隊總量與 96 並行連線預留上限保護）。', '启用排队时最多等待请求数（1–32，默认 16；同时受 16 MiB 排队总量与 96 并行连接预留上限保护）。') }),
      field('downgradeBackoffRetries', { min: '0', max: '2', help: L('Default 0 (off). Set 1–2 to retry transient quota-downgrade 429 (downgradeReason=8) on the same account with 4–9s jittered pacing when no alternative account is available. Hard exhaustion (429) never retries.', '預設 0（關閉）。設為 1–2 時，若無其他可用帳號且遇到瞬時降級 429（downgradeReason=8），會在同帳號持位退避 4–9 秒重試；真正的配額耗盡絕不重試。', '默认 0（关闭）。设为 1–2 时，若无其他可用账号且遇到瞬时降级 429（downgradeReason=8），会在同账号持位退避 4–9 秒重试；真正的配额耗尽绝不重试。') }))),
    el('fieldset', {}, el('legend', {}, L('Sticky routing sessions', '固定路由工作階段')), el('div', { class: 'form-grid' }, field('sessionTtlMs'), field('maxSessions'))),
    el('fieldset', {}, el('legend', {}, L('Remote image URLs', '遠端圖片網址')), el('label', { class: 'check-label' }, el('input', { id: 'setting-allowRemoteImages', name: 'allowRemoteImages', type: 'checkbox', role: 'switch', checked: draft.allowRemoteImages === true, disabled: S.settingsBusy, 'aria-describedby': 'remote-images-help', onChange: event => changed('allowRemoteImages', event.target.checked) }), L('Allow remote image URLs', '允許遠端圖片 URL')), el('p', { class: 'help', id: 'remote-images-help' }, L('Off by default. When enabled, the gateway downloads public images and uploads them to Google. The image host sees the gateway IP. Public-address, redirect, size and timeout protections always apply. Base64 images are unaffected. Save to apply to new requests; requests already running may finish.', '預設關閉。開啟後，閘道會下載公網圖片並上傳 Google；圖片網站會見到閘道 IP。公網位址、重新導向、大小及逾時保護一直有效。Base64 圖片不受影響。儲存後套用至新請求；已執行的請求可能繼續完成。'))),
    el('fieldset', {}, el('legend', {}, L('MCP endpoint (POST /mcp)', 'MCP 端點（POST /mcp）')), el('label', { class: 'check-label' }, el('input', { id: 'setting-mcpEnabled', name: 'mcpEnabled', type: 'checkbox', role: 'switch', checked: draft.mcpEnabled !== false, disabled: S.settingsBusy, 'aria-describedby': 'mcp-enabled-help', onChange: event => changed('mcpEnabled', event.target.checked) }), L('Enable MCP Streamable HTTP endpoint', '啟用 MCP Streamable HTTP 端點')), el('p', { class: 'help', id: 'mcp-enabled-help' }, L('On by default. Exposes ask_gemini, gemini_search, and gemini_quota at POST /mcp using the same Bearer API keys, Origin allowlist, and multi-account pool. Local image file paths are blocked on HTTP /mcp. Save to apply to new requests; requests already running may finish.', '預設開啟。於 POST /mcp 提供 ask_gemini、gemini_search 與 gemini_quota 工具，共用 Bearer API 金鑰、Origin 白名單及多帳戶路由池；HTTP /mcp 會封鎖本機圖片檔案路徑。儲存後套用至新請求；已執行的請求可能繼續完成。'))),
    el('fieldset', {}, el('legend', {}, L('Native YouTube analysis (native_youtube)', '原生 YouTube 影片分析（native_youtube）', '原生 YouTube 视频分析（native_youtube）')), el('label', { class: 'check-label' }, el('input', { id: 'setting-nativeYoutubeEnabled', name: 'nativeYoutubeEnabled', type: 'checkbox', role: 'switch', checked: draft.nativeYoutubeEnabled === true, disabled: S.settingsBusy, 'aria-describedby': 'native-youtube-help native-youtube-risk', onChange: event => changed('nativeYoutubeEnabled', event.target.checked) }), L('Enable Native YouTube video analysis', '啟用原生 YouTube 影片分析', '启用原生 YouTube 视频分析')), el('p', { class: 'help', id: 'native-youtube-help' }, L('Off by default (can also be defaulted via GATEWAY_NATIVE_YOUTUBE=1|0 or set via gemini-gateway native-youtube). Enables native_youtube on /v1/* and gemini_youtube on POST /mcp using Google native youtube_tool. native_search stays temporaryChat: true; explicit gemini-neon/gemini-carbon/gemini-helium turns use persisted (non-temporary) chat because temporaryChat makes upstream ignore the requested mode. Save to apply to new requests.', '預設關閉（亦可透過 GATEWAY_NATIVE_YOUTUBE=1|0 設預設值，或用 gemini-gateway native-youtube 指令控制）。開啟後於 /v1/* 提供 native_youtube 及於 POST /mcp 提供 gemini_youtube；native_search 維持臨時對話（temporaryChat: true）；gemini-neon／gemini-carbon／gemini-helium 等指定模式回合必須使用非臨時對話（會寫入 Gemini 歷史），因為 temporaryChat 會令上游忽略指定模式。儲存後套用至新請求。', '默认关闭（也可通过 GATEWAY_NATIVE_YOUTUBE=1|0 设置默认值，或用 gemini-gateway native-youtube 命令控制）。开启后在 /v1/* 提供 native_youtube 并在 POST /mcp 提供 gemini_youtube；native_search 维持临时对话（temporaryChat: true）；gemini-neon／gemini-carbon／gemini-helium 等指定模式回合必须使用非临时对话（会写入 Gemini 历史），因为 temporaryChat 会让上游忽略指定模式。保存后应用于新请求。')), notice(L('Risk & boundary: Google upstream has no YouTube-only scope — each native_youtube turn temporarily disables temporaryChat with global native tools enabled. The gateway rejects and withholds any response reporting other native tools (502) and runs best-effort DeleteConversation cleanup afterward, but cannot prevent Google server-side from attempting connected personal extensions (e.g. Gmail/Drive) under prompt injection, and a network error during cleanup may leave that conversation in Gemini history (conversationCleanedUp: false). Enable only for trusted callers, or disable personal Workspace extensions / use a dedicated Google account when sharing access.', '風險與邊界：Google 上游協議沒有「僅限 YouTube」權限鎖，每次 native_youtube 回合均須暫時停用 temporaryChat 並開啟全域原生工具。閘道會攔截並扣留任何回報非 YouTube 工具的回應（502），並於結束後盡力以 DeleteConversation 刪除該對話，但無法阻止 Google 伺服器端在遭遇提示詞注入時嘗試存取已連結的個人擴充功能（如 Gmail／Drive）；若刪除時斷網，該回合亦可能殘留於 Gemini 歷史紀錄（conversationCleanedUp: false）。建議只對受信任呼叫端啟用；如需共用存取，請關閉個人 Workspace 擴充功能或改用不含私人資料的獨立帳號。', '风险与边界：Google 上游协议没有“仅限 YouTube”权限锁，每次 native_youtube 回合均须暂时停用 temporaryChat 并开启全局原生工具。网关会拦截并扣留任何回报非 YouTube 工具的响应（502），并在结束后尽力通过 DeleteConversation 删除该对话，但无法阻止 Google 服务器端在遭遇提示词注入时尝试访问已关联的个人扩展（如 Gmail/Drive）；若删除时断网，该回合也可能残留在 Gemini 历史记录中（conversationCleanedUp: false）。建议仅对受信任调用方启用；如需共享访问，请关闭个人 Workspace 扩展或改用不含私人数据的独立账号。'), 'amber', { id: 'native-youtube-risk' })),
    el('fieldset', {}, el('legend', {}, L('Prefix cache (Robin continuation)', '前綴重用（Robin 對話續接）', '前缀复用（Robin 对话续接）')), el('label', { class: 'check-label' }, el('input', { id: 'setting-prefixCacheEnabled', name: 'prefixCacheEnabled', type: 'checkbox', role: 'switch', checked: draft.prefixCacheEnabled === true, disabled: S.settingsBusy, 'aria-describedby': 'prefix-cache-help', onChange: event => changed('prefixCacheEnabled', event.target.checked) }), L('Enable stateless prefix-cache continuation', '啟用無狀態前綴重用續接', '启用无状态前缀复用续接')), S.overview?.prefixCache && el('p', { class: 'help mono', id: 'prefix-cache-stats' }, prefixCacheStatsText(S.overview.prefixCache)), el('div', { class: 'actions' }, link('prefix-cache', [icon('prefix-cache'), L('Inspect & clear live handles →', '檢視與清理即時游標 →', '查看与清理实时游标 →')], { id: 'settings-prefix-cache-link', class: 'button compact quiet' })), el('p', { class: 'help', id: 'prefix-cache-help' }, L('On by default (set GATEWAY_PREFIX_CACHE=0 to opt out; cursor limits tunable at startup via GATEWAY_PREFIX_CACHE_MAX_ENTRIES and GATEWAY_PREFIX_CACHE_MAX_PER_OWNER). Reuses in-memory Robin continuation handles for exact-matching conversation prefixes (note: explicit gemini-neon/gemini-carbon/gemini-helium turns are persisted in the Google account Gemini history; only Auto/mode 6 stay temporaryChat: true) so multi-turn text and prompt-tool sessions send only the new delta and avoid creating a new Gemini history chat on every turn (prompt-payload bytes saved only; no guaranteed proportional drop in weekly quota). Clients remain 100% stateless; structured output (response_format), native search, and native YouTube bypass automatically (and turns adding new media in the delta fall back to full replay, while gemini-auto and text follow-ups after historical media stay eligible), and stale handles fall back seamlessly to full replay. Enabling this option overrides store: false for continuation caching only (store: true still returns HTTP 400): cursors live in RAM only, are isolated per API key, and stay reusable for up to 60 minutes idle or 3 hours total; the prefix cache keeps no retrievable responses. Turning off immediately clears in-memory cursors.', '預設開啟（可透過 GATEWAY_PREFIX_CACHE=0 停用；游標上限可於啟動時以 GATEWAY_PREFIX_CACHE_MAX_ENTRIES 及 GATEWAY_PREFIX_CACHE_MAX_PER_OWNER 調整）。對完全吻合的對話前綴重用記憶體中的 Robin 續接控制碼（注意：gemini-neon／gemini-carbon／gemini-helium 等指定模式回合會寫入 Google 帳戶的 Gemini 歷史；只有 Auto／mode 6 維持 temporaryChat: true），讓多輪文字與工具迴圈只傳送新 Delta 並大幅減少 Gemini 歷史對話堆積（只節省提示內容位元組，不保證每週配額按比例下降）。客戶端維持 100% 無狀態；結構化輸出（response_format）、原生搜尋與原生 YouTube 會自動略過（而新 Delta 夾帶媒體／檔案附件的回合會改用完整重播，gemini-auto 及歷史媒體後的純文字追問則仍可重用），失效控制碼則於首字輸出前無縫回退完整重播。啟用此選項會忽略 store: false，但僅用於續接控制碼（store: true 仍然回傳 HTTP 400）：游標只存於記憶體、按 API 金鑰隔離，最長於閒置 60 分鐘或建立後 3 小時內可重用；此重用機制不會保存任何可供日後檢索的回覆。關閉時會立即清空記憶體游標。', '默认开启（可通过 GATEWAY_PREFIX_CACHE=0 停用；游标上限可在启动时通过 GATEWAY_PREFIX_CACHE_MAX_ENTRIES 和 GATEWAY_PREFIX_CACHE_MAX_PER_OWNER 调整）。对完全匹配的对话前缀复用内存中的 Robin 续接句柄（注意：gemini-neon／gemini-carbon／gemini-helium 等指定模式回合会写入 Google 账户的 Gemini 历史；只有 Auto／mode 6 维持 temporaryChat: true），让多轮文本与工具循环只发送新 Delta 并大幅减少 Gemini 历史对话堆积（仅节省提示内容字节，不保证每周配额按比例下降）。客户端保持 100% 无状态；结构化输出（response_format）、原生搜索与原生 YouTube 会自动跳过（而新 Delta 夹带媒体／文件附件的回合会改用完整重播，gemini-auto 及历史媒体后的纯文本追问仍可复用），失效句柄在首字输出前无缝回退完整重播。启用此选项会忽略 store: false，但仅用于续接句柄（store: true 仍返回 HTTP 400）：游标只保存在内存、按 API 密钥隔离，最长在闲置 60 分钟或创建后 3 小时内可复用；此复用机制不会保存任何可供日后检索的回复。关闭时会立即清空内存游标。'))),
    el('fieldset', {}, el('legend', {}, L('Auto-delete Gemini conversations', '自動刪除 Gemini 對話', '自动删除 Gemini 对话')), el('label', { class: 'check-label' }, el('input', { id: 'setting-autoDeleteConversations', name: 'autoDeleteConversations', type: 'checkbox', role: 'switch', checked: draft.autoDeleteConversations !== false, disabled: S.settingsBusy, 'aria-describedby': 'auto-delete-help', onChange: event => changed('autoDeleteConversations', event.target.checked) }), L('Auto-delete retired Gemini conversations (request-triggered, default ON)', '自動刪除已淘汰的 Gemini 對話（請求觸發，預設開啟）', '自动删除已淘汰的 Gemini 对话（请求触发，默认开启）')), S.overview?.prefixCache?.autoCleanup && el('p', { class: 'help mono', id: 'auto-delete-stats' }, L(`Auto-cleanup: ${num(S.overview.prefixCache.autoCleanup.deleted ?? 0)} deleted · ${num(S.overview.prefixCache.autoCleanup.pending ?? 0)} pending · ${num(S.overview.prefixCache.autoCleanup.failed ?? 0)} failed · ${num(S.overview.prefixCache.autoCleanup.skippedActive ?? 0)} skipped active`, `自動清理：已刪除 ${num(S.overview.prefixCache.autoCleanup.deleted ?? 0)} · 待處理 ${num(S.overview.prefixCache.autoCleanup.pending ?? 0)} · 失敗 ${num(S.overview.prefixCache.autoCleanup.failed ?? 0)} · 略過活躍 ${num(S.overview.prefixCache.autoCleanup.skippedActive ?? 0)}`, `自动清理：已删除 ${num(S.overview.prefixCache.autoCleanup.deleted ?? 0)} · 待处理 ${num(S.overview.prefixCache.autoCleanup.pending ?? 0)} · 失败 ${num(S.overview.prefixCache.autoCleanup.failed ?? 0)} · 跳过活跃 ${num(S.overview.prefixCache.autoCleanup.skippedActive ?? 0)}`)), el('p', { class: 'help', id: 'auto-delete-help' }, L('On by default (set GATEWAY_AUTO_DELETE_CONVERSATIONS=0 to opt out). Uses zero background timers: sweeps up to 2 retired conversations per incoming /v1/* request or turn completion when handles expire, get evicted, or finish uncached/failed/aborted. Active cached conversations are never deleted.', '預設開啟（可透過 GATEWAY_AUTO_DELETE_CONVERSATIONS=0 停用）。不使用任何背景計時器，僅於新請求進入或回合結束時觸發清理（每次最多 2 筆），刪除已從前綴重用淘汰、未命中重用或失敗／中斷的非臨時對話；仍在使用中的重用游標對話不會被刪除。', '默认开启（可通过 GATEWAY_AUTO_DELETE_CONVERSATIONS=0 停用）。不使用任何后台定时器，仅在新请求进入或回合结束时触发清理（每次最多 2 条），删除已从前缀缓存淘汰、未命中缓存或失败／中断的非临时对话；仍在使用的缓存对话不会被删除。'))),
    el('div', { class: 'capability-fact', id: 'setting-continuation' }, el('strong', {}, L('Opaque continuation: unsupported', '不透明對話續接：不支援')), el('p', { class: 'help' }, L('Read-only capability. Clients replay full history; the gateway does not summarize it. Session limits control local routing, not stored conversations.', '唯讀能力說明。客戶端重播完整歷史，閘道不會另做摘要。工作階段限制僅控制本機路由，並非對話儲存。'))),
    el('p', { class: 'help', id: 'draft-state', role: 'status' }, settingsDirty() ? L('Unsaved draft retained when changing pages.', '未儲存草稿會在切換頁面時保留。') : L('No unsaved changes.', '沒有未儲存變更。')),
    el('div', { class: 'actions' }, el('button', { type: 'submit', id: 'save-settings', class: 'primary', disabled: S.settingsBusy || !settingsDirty() }, S.settingsBusy ? L('Saving…', '儲存中…') : L('Save changes', '儲存變更')), btn(L('Discard draft', '捨棄草稿'), () => { S.draft = null; S.settingsError = ''; S.settingsSaved = false; updateContent(); }, { id: 'discard-settings', disabled: S.settingsBusy || !S.draft })),
    notice(S.settingsError || (S.settingsSaved ? t('saved') : ''), S.settingsError ? 'rose' : 'teal', { id: 'settings-feedback', role: S.settingsError ? 'alert' : 'status', hidden: !S.settingsError && !S.settingsSaved }));
  const diagnostics = panel(L('Sanitized diagnostics', '已清理的診斷資料'), L('Manual snapshots only; no prompts, raw logs or credentials.', '只會手動讀取快照；不含提示詞、原始日誌或憑證。'), body(el('div', { class: 'form-stack' },
    el('p', { class: 'help', id: 'diagnostics-snapshot' }, S.diagnosticsAt ? L('Read at: ', '讀取時間：') + date(S.diagnosticsAt) : L('Not loaded. No background diagnostic request.', '尚未讀取，不會在背景請求診斷。')),
    el('div', { class: 'actions' }, btn(S.diagnostics ? L('Refresh diagnostics', '重新讀取診斷') : L('Load diagnostics', '讀取診斷資料'), loadDiagnostics, { id: 'load-diagnostics', disabled: Boolean(S.diagnosticsBusy) }), btn([icon('download'), L('Export diagnostics', '匯出診斷資料')], () => download('diagnostics', { demo: DEMO, snapshotAt: S.diagnosticsAt, diagnostics: S.diagnostics }), { id: 'export-diagnostics', disabled: !S.diagnostics })),
    S.diagnostics && fold('diagnostics-details', L('Sanitized diagnostic JSON', '已清理的診斷 JSON'), el('pre', { id: 'diagnostics-output', tabindex: '0' }, JSON.stringify(S.diagnostics, null, 2)), S.diagnosticsOpen), S.diagnosticsError && notice(S.diagnosticsError, 'rose', { role: 'alert' }))));
  return [updatePanel(), panel(L('Resource limits', '資源限制'), L('Changes apply only when saved.', '儲存後才會套用變更。'), body(form)), fold('advanced', L('Advanced', '進階'), el('div', { class: 'stack' }, el('div', { class: 'advanced-links' }, ['models', 'prefix-cache', 'requests', 'sessions', 'playground', 'overview'].map(navLink)), btn(L('Reload saved admin data', '重新載入已儲存管理資料'), () => refresh(), { id: 'refresh' }), el('p', { class: 'help' }, L('Reloads local records only; use Refresh all on Accounts to read Google usage.', '只重新載入本機紀錄；請在帳戶頁按「全部更新」查詢 Google 用量。')), panel(L('Runtime facts', '執行環境資料'), null, body(definition([[L('Version', '版本'), S.overview.version], [L('Transport', '傳輸'), mono(S.overview.mode)], [L('Tool protocol', '工具協議'), mono(S.overview.toolProtocol)], [L('MCP endpoint', 'MCP 端點'), settings.mcpEnabled === false ? L('Disabled', '已停用') : mono(gatewayMcpUrl())], [L('Native YouTube', '原生 YouTube'), settings.nativeYoutubeEnabled === true ? L('Enabled', '已啟用') : L('Disabled', '已停用')], [L('Prefix cache', '前綴重用', '前缀复用'), settings.prefixCacheEnabled === true ? L('Enabled', '已啟用', '已启用') : L('Disabled', '已停用', '已停用')], [L('Auto-delete conversations', '自動刪除對話', '自动删除对话'), settings.autoDeleteConversations !== false ? L('Enabled', '已啟用', '已启用') : L('Disabled', '已停用', '已停用')], [L('Burst queueing', '突發排隊', '突发排队'), settings.queueWaitMs > 0 ? mono(`${settings.queueWaitMs} ms · max ${settings.queueMaxPending ?? 16}`) : L('Disabled', '已停用', '已停用')], [L('Downgrade backoff', '降級退避重試', '降级退避重试'), settings.downgradeBackoffRetries > 0 ? mono(`${settings.downgradeBackoffRetries}x`) : L('Disabled', '已停用', '已停用')], [L('Bind host', '綁定位址'), mono(settings.host)], [L('Port', '連接埠'), mono(settings.port)], [L('Maximum body size', '請求內容大小上限'), finite(settings.maxBodyBytes) ? `${num(settings.maxBodyBytes)} bytes` : L('Not supplied', '未提供')]]))), diagnostics), false, { class: 'panel advanced-area' })];
}
function settingsDirty() { return Boolean(S.draft && Object.keys(S.draft).some(key => editableSettings.includes(key) && S.draft[key] !== S.settings?.[key])); }
async function saveSettings() {
  if (S.settingsBusy || !settingsDirty() || !$('settings-form').reportValidity()) return;
  S.settingsBusy = true; S.settingsError = ''; S.settingsSaved = false; const epoch = S.epoch;
  const payload = Object.fromEntries(Object.keys(S.draft).filter(key => editableSettings.includes(key) && S.draft[key] !== S.settings?.[key]).map(key => [key, S.draft[key]])); updateContent();
  try { const updated = await api('/settings', { method: 'PATCH', data: payload }); if (epoch !== S.epoch) return; S.settings = updated && typeof updated === 'object' ? { ...S.settings, ...updated } : { ...S.settings, ...payload }; S.overview.settings = S.settings; S.draft = null; S.settingsSaved = true; toast(t('saved')); }
  catch (error) { if (epoch === S.epoch) S.settingsError = safeError(error); }
  finally { S.settingsBusy = false; if (epoch === S.epoch && S.authenticated) updateContent(); }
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
  if (S.diagnosticsBusy) return; S.diagnosticsBusy = true; S.diagnosticsError = ''; const epoch = S.epoch; updateContent();
  try { const result = await api('/diagnostics'); if (epoch !== S.epoch) return; S.diagnostics = sanitizeDiagnostics(result); S.diagnosticsAt = new Date().toISOString(); S.diagnosticsOpen = true; S.folds['diagnostics-details'] = true; }
  catch (error) { if (epoch === S.epoch) S.diagnosticsError = safeError(error); }
  finally { S.diagnosticsBusy = false; if (epoch === S.epoch && S.authenticated) updateContent(); }
}

const D = { generation: 0, busy: false, returnFocus: null, cleanup: null };
function closeDialog() {
  const dialog = $('action-dialog'); const focus = D.returnFocus;
  D.generation++; D.busy = false; D.cleanup?.(); D.cleanup = null;
  if (dialog.open) dialog.close(); dialog.replaceChildren();
  if (focus && focus !== document.body && focus.isConnected && !focus.disabled && focus.getClientRects?.().length) focus.focus({ preventScroll: true }); else if (D.returnSelector && [...document.querySelectorAll(D.returnSelector.selector)].some(node => node.getClientRects().length)) restoreFocus(D.returnSelector); else (S.selectedAccountId && !$('account-drawer')?.hidden ? $('account-drawer') : $('main'))?.focus({ preventScroll: true });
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
    try { const result = await onSubmit(); if (generation === D.generation && epoch === S.epoch && result !== false) closeDialog(); }
    catch (err) { if (generation === D.generation && epoch === S.epoch && S.authenticated) { error.textContent = safeError(err); error.hidden = false; error.setAttribute('tabindex', '-1'); error.focus(); } }
    finally { if (generation === D.generation) { D.busy = false; cancel.disabled = false; submit.disabled = false; submit.textContent = submitText; } }
  } }, el('h2', { id: 'dialog-title' }, title), el('p', { id: 'dialog-description' }, description), content, error, el('div', { class: 'dialog-actions' }, cancel, onSubmit && submit));
  dialog.replaceChildren(form); if (!dialog.open) dialog.showModal(); cancel.focus();
  return form;
}
function confirmDialog(title, description, context, action, submitText = t('confirm'), danger = false) {
  return openDialog(title, description, el('div', { class: 'dialog-context' }, context), action, submitText, danger);
}
function labelDialog(title, description, value, submitText, action) {
  const input = el('input', { id: 'dialog-label', name: 'label', required: true, maxlength: '120', value, autocomplete: 'off' });
  openDialog(title, description, el('label', {}, t('label'), input), async () => { const label = input.value.trim(); if (!label) { input.setCustomValidity(L('Enter a label.', '請輸入標籤。')); input.reportValidity(); return false; } return action(label); }, submitText);
  input.addEventListener('input', () => input.setCustomValidity('')); input.focus();
}
async function mutationDone(message = t('saved')) { closeDialog(); toast(DEMO ? `${t('demo')} · ${message}` : message); await refresh(); }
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
function signInControls() {
  const pending = Boolean(OAuth.attempt);
  return el('div', { class: 'sign-in-controls' },
    el('label', { class: 'terms-consent' }, el('input', { id: 'login-accept-terms', type: 'checkbox', role: 'switch', checked: S.loginAcceptTerms, disabled: pending, 'aria-describedby': 'login-terms-tooltip', onChange: event => { S.loginAcceptTerms = event.target.checked; } }), L('Accept Gemini ToS', '接受 Gemini 條款')),
    el('span', { class: 'terms-tooltip', onMouseleave: event => delete event.currentTarget.dataset.dismissed }, btn('?', event => { delete event.currentTarget.parentElement.dataset.dismissed; event.currentTarget.focus({ preventScroll: true }); }, { class: 'terms-help', 'aria-label': L('About Gemini terms consent', '關於 Gemini 條款同意'), 'aria-describedby': 'login-terms-tooltip', onFocus: event => delete event.currentTarget.parentElement.dataset.dismissed, onKeydown: event => { if (event.key === 'Escape') { event.stopPropagation(); event.currentTarget.parentElement.dataset.dismissed = 'true'; event.currentTarget.blur(); } } }), el('span', { id: 'login-terms-tooltip', role: 'tooltip' }, L('Gemini requires accepted terms before use. Off: sign in only; this gateway will not accept for you. You can accept in the official Gemini App instead.', '未接受 Gemini 條款就無法使用。關閉：只登入，閘道不會代你接受。你亦可自行開啟官方 Gemini App 接受。'))),
    btn([icon('plus'), L('Google sign-in', 'Google 登入')], addAccount, { id: 'add-account', disabled: pending }),
    btn(L('Custom OAuth client', '自訂 OAuth 用戶端', '自定义 OAuth 客户端'), addAccountWithClient, { id: 'add-account-client', class: 'compact', disabled: pending, title: L('Use for accounts that Google restricts to a specific OAuth client.', '適用於被 Google 限制只允許特定 OAuth 用戶端的帳戶。', '适用于被 Google 限制只允许特定 OAuth 客户端的账号。') }));
}
function accountReconnectView(a) {
  if (!accountNeedsSignIn(a)) return null;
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
    async () => { const epoch = S.epoch; try { await api(`/accounts/${encodeURIComponent(a.id)}/terms/accept`, { method: 'POST', data: { confirmed: true } }); } catch (error) { if (epoch === S.epoch && S.authenticated) await refresh(); throw error; } if (epoch !== S.epoch) return false; await mutationDone(L('Gemini terms acceptance recorded. No model request sent.', '已記錄接受 Gemini 條款，未發送模型請求。')); }, L('I agree · accept terms', '我同意 · 接受條款'));
}
// OAuth is user-initiated only. Never read a popup's Google page, URL or credentials.
const OAuth = { attempt: null };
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
function termsEvidenceView(value) {
  if (!value || !['version', 'accept'].includes(value.operation)) return null;
  const http = Number.isSafeInteger(value.upstreamHttpStatus) ? value.upstreamHttpStatus : '—', grpc = Number.isSafeInteger(value.grpcStatus) ? value.grpcStatus : '—';
  return el('div', { class: 'form-stack', 'data-tos-evidence': '' }, el('strong', {}, value.operation === 'version' ? L('Failed step: read terms version', '失敗步驟：讀取條款版本') : L('Failed step: accept terms', '失敗步驟：接受條款')), mono(`Google HTTP ${http} · gRPC ${grpc}`), typeof value.upstreamMessage === 'string' && value.upstreamMessage && el('pre', { tabindex: '0', 'data-tos-message': '' }, value.upstreamMessage.slice(0, 2048)));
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
      S.accountQuery = ''; S.accountStatus = ''; S.accountAttention = false; S.accountCategory = ''; S.accountQuickFilter = '';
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
  labelDialog(L('Create an API key', '建立 API 金鑰'), L('Name the client or tool that will use this key (for example: Cursor, Codex CLI, or Open WebUI).', '為使用此金鑰的客戶端或工具命名（例如：Cursor、Codex CLI 或 Open WebUI）。'), '', L('Create key', '建立金鑰'), async label => {
    const epoch = S.epoch; const result = await api('/keys', { method: 'POST', data: { label } }); if (epoch !== S.epoch || !S.authenticated) return false;
    if (!result.key || !result.id) throw { code: 'INVALID_RESPONSE' };
    const secret = String(result.key);
    const secretNode = el('pre', { id: 'created-key-secret', tabindex: '0', 'aria-label': L('API key secret', 'API 金鑰秘密') }, secret);
    openDialog(L('API key ready', 'API 金鑰已就緒'), L('Copy this key into your client. You can also copy or reveal it anytime from API keys on this gateway; it is not written to browser storage, diagnostics, URLs or examples.', '請複製此金鑰至你的客戶端。你之後亦可隨時在此閘道的「API 金鑰」頁複製或顯示；金鑰不會寫入瀏覽器儲存、診斷、URL 或範例。'), el('div', { class: 'form-stack' }, DEMO && badge(L('SYNTHETIC DEMO KEY · NOT VALID', '合成示範金鑰 · 無效'), 'amber'), el('div', { class: 'dialog-context' }, el('strong', {}, label)), secretNode, btn([icon('copy'), L('Copy API key', '複製 API 金鑰')], () => copy(secret), { id: 'copy-created-key' }), btn(L('Continue to client setup', '前往客戶端設定'), () => { closeDialog(); goto('models'); }, { id: 'continue-key-setup', class: 'primary' })), null);
    D.cleanup = () => { secretNode.textContent = ''; }; toast(L('API key created.', '已建立 API 金鑰。'));
    await refresh(); return false;
  });
}
function revokeKey(key) {
  confirmDialog(L('Revoke this API key?', '撤銷此 API 金鑰？'), L('Clients using this key will lose access. This cannot be undone. Create a replacement first if uninterrupted access is needed.', '使用此金鑰的客戶端將失去存取權，此操作無法還原。如需保持存取，請先建立替代金鑰。'), key.preview ? `${key.label} · ${key.preview}` : key.label, async () => { revealedKeys.delete(key.id); await api(`/keys/${encodeURIComponent(key.id)}`, { method: 'DELETE' }); await mutationDone(L('API key revoked.', '已撤銷 API 金鑰。')); }, L('Revoke key', '撤銷金鑰'), true);
}
function reviewPlayground() {
  if (S.testBusy || !S.prompt.trim() || !S.testModel || !modelOptions().some(([m]) => m === S.testModel)) return;
  const model = S.testModel, prompt = S.prompt, thinkingLevel = playgroundThinkingLevel(model);
  confirmDialog(L('Send a model request?', '發送模型請求？'), DEMO ? L('This demo returns a clearly labelled synthetic response. No network or provider request will occur.', '此示範會回傳有明確標示的合成回應，不會發送網絡或供應商請求。') : L('Your message will be sent to the selected model and may consume provider quota. This is a real non-streaming request. Canceling locally does not guarantee that usage is avoided.', '訊息將發送至所選模型，可能消耗供應商配額。這是真實非串流請求，在本地取消並不保證不會產生用量。'), el('div', {}, mono(model), el('p', { class: 'help' }, L(`${prompt.length} characters · thinking_level: ${thinkingLevel ?? 'default'} · no tools`, `${prompt.length} 個字元 · thinking_level: ${thinkingLevel ?? '預設'} · 不含工具`))), () => { closeDialog(); runPlayground(model, prompt); }, DEMO ? L('Run synthetic demo', '執行合成示範') : L('Confirm & send request', '確認並發送請求'));
}
async function runPlayground(model, prompt) {
  if (S.testBusy) return; S.testBusy = true; S.output = ''; S.testError = ''; S.testResult = null; const epoch = S.epoch, started = Date.now();
  const metadata = { model, at: new Date().toISOString(), status: null, mode: null, thinking: null, durationMs: null };
  const controller = new AbortController(); S.testController = controller; updateContent();
  try {
    const thinkingLevel = playgroundThinkingLevel(model);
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
  finally { S.testBusy = false; S.testController = null; if (epoch === S.epoch && S.authenticated) { metadata.durationMs = Date.now() - started; S.testResult = metadata; updateContent(); } }
}

/* Synthetic fixture exists only in memory, and is constructed only under ?demo=1. */
function syncDemoAccountRouting(a) {
  a.routingAllowed = a.routingAllowed !== false;
  a.routingEligible = Boolean(a.routingAllowed && a.enabled && a.status === 'ready' && !accountCoolingDown(a) && !accountNeedsSignIn(a) && (!finite(a.inFlight) || a.inFlight < 2));
  return a;
}
function emptyDemoTelemetryEntry() {
  return {
    requests: 0, successes: 0, failures: 0, inFlight: 0, outputBytes: 0, retries: 0, softErrors: 0, quotaErrors: 0,
    errorCounts: { quota: 0, auth: 0, precondition: 0, transient: 0, soft_error: 0, protocol: 0, other: 0 },
    lastUsedAt: null,
  };
}
function emptyDemoModelTelemetry(models = ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto']) {
  return { zeroPromptLogging: true, models: [...models], byModel: Object.fromEntries(models.map(m => [m, emptyDemoTelemetryEntry()])) };
}
function summarizeDemoModelTelemetry(accounts = [], models = ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto']) {
  const byModel = Object.fromEntries(models.map(m => [m, emptyDemoTelemetryEntry()]));
  for (const a of accounts) {
    for (const m of models) {
      const src = a.modelTelemetry?.[m];
      if (!src) continue;
      const dst = byModel[m];
      dst.requests += src.requests || 0;
      dst.successes += src.successes || 0;
      dst.failures += src.failures || 0;
      dst.inFlight += src.inFlight || 0;
      dst.outputBytes += src.outputBytes || 0;
      dst.retries += src.retries || 0;
      dst.softErrors += src.softErrors || 0;
      dst.quotaErrors += src.quotaErrors || 0;
      for (const cat of TELEMETRY_ERROR_CATEGORIES) dst.errorCounts[cat] += src.errorCounts?.[cat] || 0;
      if (src.lastUsedAt && (!dst.lastUsedAt || Date.parse(src.lastUsedAt) > Date.parse(dst.lastUsedAt))) dst.lastUsedAt = src.lastUsedAt;
    }
  }
  return { zeroPromptLogging: true, models: [...models], byModel };
}
function syncDemoState(target = demo) {
  if (!target) return target;
  target.accounts.forEach(syncDemoAccountRouting);
  target.ready = target.accounts.some(accountRoutingEligible);
  return target;
}
function makeDemo() {
  const now = Date.now(), ago = seconds => new Date(now - seconds * 1000).toISOString();
  const models = ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto'];
  const entry = (requests, successes, failures, inFlight, outputBytes, retries, softErrors, quotaErrors, errorCounts, lastUsedAt) => ({
    requests, successes, failures, inFlight, outputBytes, retries, softErrors, quotaErrors,
    errorCounts: { quota: 0, auth: 0, precondition: 0, transient: 0, soft_error: 0, protocol: 0, other: 0, ...errorCounts },
    lastUsedAt,
  });
  const accounts = [
    {
      id: 'acct_primary', label: 'Primary workspace', enabled: true, status: 'ready', authenticationStatus: 'signed_in', cooldownUntil: null, lastUsedAt: ago(12), inFlight: 2, requests: 1842, failures: 8,
      quota: { source: 'unknown', remainingPercent: null, updatedAt: null },
      subscription: { source: 'official', status: 'ok', tier: 'pro', updatedAt: ago(600) },
      modelTelemetry: {
        'gemini-helium': entry(1120, 1114, 5, 1, 4820480, 4, 1, 2, { quota: 2, transient: 1, soft_error: 1, protocol: 1 }, ago(12)),
        'gemini-auto': entry(394, 393, 1, 0, 1343488, 1, 0, 0, { transient: 1 }, ago(30)),
        'gemini-neon': entry(540, 537, 2, 1, 2359296, 2, 1, 1, { quota: 1, soft_error: 1 }, ago(45)),
      },
    },
    {
      id: 'acct_secondary', label: 'Secondary workspace', enabled: true, status: 'ready', authenticationStatus: 'signed_in', cooldownUntil: null, lastUsedAt: ago(38), inFlight: 1, requests: 946, failures: 4,
      quota: { source: 'unknown', remainingPercent: null, updatedAt: null },
      subscription: { source: 'unknown', status: 'unknown', tier: 'unknown', updatedAt: null },
      modelTelemetry: {
        'gemini-helium': entry(580, 577, 2, 1, 2146304, 2, 1, 1, { quota: 1, soft_error: 1 }, ago(38)),
        'gemini-neon': entry(266, 265, 1, 0, 983040, 1, 0, 0, { precondition: 1 }, ago(120)),
        'gemini-auto': entry(100, 99, 1, 0, 245760, 1, 0, 0, { protocol: 1 }, ago(310)),
      },
    },
    {
      id: 'acct_reserve', label: 'Reserve account', enabled: true, status: 'ready', authenticationStatus: 'signed_in', cooldownUntil: null, lastUsedAt: ago(280), inFlight: 0, requests: 218, failures: 6,
      quota: { source: 'unknown', remainingPercent: null, updatedAt: null },
      subscription: { source: 'official', status: 'ok', tier: 'plus', updatedAt: ago(900) },
      planExcludedModels: ['gemini-neon', 'gemini-carbon'],
      modelTelemetry: {
        'gemini-helium': entry(132, 129, 3, 0, 512000, 3, 1, 1, { quota: 1, transient: 1, soft_error: 1 }, ago(280)),
        'gemini-neon': entry(62, 60, 2, 0, 229376, 1, 0, 1, { quota: 1, transient: 1 }, ago(640)),
        'gemini-auto': entry(24, 23, 1, 0, 61440, 0, 0, 0, { other: 1 }, ago(1420)),
      },
    },
    {
      id: 'acct_reconnect', label: 'Reconnect needed', enabled: false, status: 'login_required', authenticationStatus: 'login_required', cooldownUntil: null, lastUsedAt: ago(86400), inFlight: 0, requests: 126, failures: 2,
      quota: { source: 'unknown', remainingPercent: null, updatedAt: null },
      subscription: { source: 'unknown', status: 'unknown', tier: 'unknown', updatedAt: null },
      modelTelemetry: {
        'gemini-helium': entry(72, 71, 1, 0, 262144, 0, 0, 0, { auth: 1 }, ago(86400)),
        'gemini-neon': entry(38, 37, 1, 0, 131072, 0, 0, 0, { auth: 1 }, ago(90200)),
        'gemini-auto': entry(16, 16, 0, 0, 36864, 0, 0, 0, {}, ago(94800)),
      },
    },
  ];
  const requests = Array.from({ length: 64 }, (_, i) => ({ id: `req_demo_${String(6400 - i).padStart(5, '0')}`, at: ago(i * 22 + 12), path: i % 4 ? '/v1/chat/completions' : '/v1/responses', model: ['gemini-helium', 'gemini-neon', 'gemini-auto'][i % 3], accountId: i % 5 === 0 ? 'acct_reserve' : i % 2 ? 'acct_primary' : 'acct_secondary', status: i % 17 === 5 ? 429 : i % 23 === 12 ? 502 : 200, durationMs: 360 + ((i * 237 + 103) % 1850) + (i % 9 === 0 ? 900 : 0), errorCode: i % 17 === 5 ? 'RATE_LIMITED' : i % 23 === 12 ? 'UPSTREAM_UNAVAILABLE' : null, toolCalls: i % 6 === 0 ? 1 : 0, continued: false }));
  const sessions = Array.from({ length: 8 }, (_, i) => ({ id: `sess_demo_${String(i + 1).padStart(3, '0')}`, accountId: i % 2 ? 'acct_secondary' : 'acct_primary', turns: [12, 6, 3, 8, 2, 17, 4, 1][i], lastUsedAt: ago(i * 58 + 12), inFlight: i < 3 ? 1 : 0 }));
  const settings = { host: '127.0.0.1', port: 18989, timeoutMs: 120000, maxConcurrent: 6, maxRequestImages: 24, queueWaitMs: 0, queueMaxPending: 16, downgradeBackoffRetries: 0, prefixCacheEnabled: true, autoDeleteConversations: true, maxBodyBytes: 4194304, continuation: false, allowRemoteImages: false, mcpEnabled: true, nativeYoutubeEnabled: false, sessionTtlMs: 1800000, maxSessions: 256 };
  return syncDemoState({
    version: 'demo', uptimeSeconds: 31384, mode: 'native-direct', toolProtocol: 'prompt', ready: true,
    metrics: { requests: 3132, errors: 20, active: 3, successRate: 99.36, p50Ms: 1248, p95Ms: 2840 },
    accounts, sessions,
    failovers: [{ at: ago(285), sessionId: 'sess_demo_003', from: 'acct_reserve', to: 'acct_primary', reason: 'rate_limit' }, { at: ago(2140), sessionId: 'sess_demo_006', from: 'acct_primary', to: 'acct_secondary', reason: 'network_error' }],
    requests,
    audit: [{ id: 'audit_demo_4', at: ago(340), action: 'account.disabled', target: 'acct_reconnect' }, { id: 'audit_demo_3', at: ago(1250), action: 'key.created', target: 'Development client' }, { id: 'audit_demo_2', at: ago(5400), action: 'settings.updated', target: 'runtime' }, { id: 'audit_demo_1', at: ago(7200), action: 'admin.login', target: 'admin-session' }],
    models, modelTelemetry: summarizeDemoModelTelemetry(accounts, models), settings, keyCount: 2,
    prefixCache: {
      enabled: true, entries: 5, available: 4, leased: 1, maxEntries: 128, maxEntriesPerOwner: 8,
      idleTtlMs: 3600000, maxAgeMs: 10800000, maxTurnsPerConversation: 64,
      hits: 42, misses: 14, seeds: 14, fallbacks: 1, bypasses: 7, evictions: 3, savedWireBytes: 482304,
      commitRejections: {},
      autoCleanup: { pending: 0, deleted: 12, failed: 0, skippedActive: 0, dropped: 0, sweeping: false },
      accounts: [
        { accountId: 'acct_primary', entries: 3, available: 2, leased: 1, turns: 19 },
        { accountId: 'acct_secondary', entries: 2, available: 2, leased: 0, turns: 8 },
        { accountId: 'acct_reserve', entries: 0, available: 0, leased: 0, turns: 0 },
        { accountId: 'acct_reconnect', entries: 0, available: 0, leased: 0, turns: 0 },
      ],
    },
    keys: [{ id: 'key_demo_client', label: 'Development client', secret: 'DEMO_ONLY_CLIENT_KEY_9f2b', preview: 'DEMO_O••••••9f2b', copyable: true, createdAt: ago(1250), lastUsedAt: ago(12), revokedAt: null }, { id: 'key_demo_automation', label: 'Local automation', secret: 'DEMO_ONLY_AUTOMATION_KEY_4c8a', preview: 'DEMO_O••••••4c8a', copyable: true, createdAt: ago(86400), lastUsedAt: ago(76), revokedAt: null }, { id: 'key_demo_retired', label: 'Retired test client', preview: null, copyable: false, createdAt: ago(172800), lastUsedAt: ago(86400), revokedAt: ago(7200) }],
  });
}
const demo = DEMO ? makeDemo() : null;
let demoBulkJob = null;
function demoUsage(index = 0) {
  return { source: 'official', provider: 'google-robin', status: 'ok', updatedAt: new Date().toISOString(), usageRows: [
    { label: 'Weekly limit', providerPercent: 48 + index * 6, percentMeaning: 'used', timestampMeaning: 'window_refresh', providerTimestamp: new Date(Date.now() + 2 * 86400000).toISOString() },
    { label: 'Current usage', providerPercent: 16 + index * 9, percentMeaning: 'used', timestampMeaning: 'window_refresh', providerTimestamp: new Date(Date.now() + 7200000).toISOString() },
  ] };
}
function setDemoScenario(value) {
  if (!DEMO || S.loading || S.settingsBusy || S.testBusy) return;
  closeDialog(); S.demoScenario = value; S.demoFault = value === 'failure';
  if (S.demoFault) { refresh(); return; }
  const fixture = makeDemo();
  if (value === 'empty') { fixture.accounts = []; fixture.sessions = []; fixture.failovers = []; fixture.requests = []; fixture.audit = []; fixture.keys = []; fixture.keyCount = 0; fixture.metrics = { requests: 0, errors: 0, active: 0, successRate: null, p50Ms: null, p95Ms: null }; fixture.modelTelemetry = emptyDemoModelTelemetry(fixture.models); fixture.prefixCache = { ...fixture.prefixCache, entries: 0, available: 0, leased: 0, hits: 0, misses: 0, seeds: 0, fallbacks: 0, bypasses: 0, evictions: 0, savedWireBytes: 0, accounts: [] }; }
  if (value === 'auth') { fixture.accounts[0].status = 'auth_error'; fixture.accounts[0].authenticationStatus = 'auth_error'; fixture.accounts[1].status = 'login_required'; fixture.accounts[1].authenticationStatus = 'login_required'; }
  if (value === 'quota') fixture.accounts.forEach((a, i) => { a.quota = demoUsage(i); });
  syncDemoState(fixture);
  Object.keys(demo).forEach(key => delete demo[key]); Object.assign(demo, fixture);
  S.keys = null; S.settings = null; S.draft = null; S.diagnostics = null; S.prefixCache = null; S.prefixCacheBusy = false; S.prefixCacheError = ''; S.settingsError = ''; S.settingsSaved = false; S.output = ''; S.testError = ''; refresh();
}
async function demoApi(path, method, data) {
  await new Promise(resolve => setTimeout(resolve, 180));
  const clone = value => JSON.parse(JSON.stringify(value));
  if (S.demoFault && path !== '/logout') throw { code: 'DEMO_SIMULATED_FAILURE', status: 503 };
  if (path === '/accounts/quota-refresh' && method === 'POST') {
    const results = demo.accounts.map(a => ({ accountId: a.id, status: a.enabled && a.authenticationStatus === 'signed_in' ? 'queued' : 'skipped', reason: a.enabled ? 'ACCOUNT_LOGIN_REQUIRED' : 'ACCOUNT_DISABLED' }));
    const skipped = results.filter(r => r.status === 'skipped').length;
    demoBulkJob = { id: 'demo-simulated-batch', status: 'running', trigger: data?.trigger || 'manual', total: results.length, completed: skipped, updated: 0, missing: 0, failed: 0, skipped, startedAt: new Date().toISOString(), finishedAt: null, results };
    return { job: clone(demoBulkJob), reused: false };
  }
  if (path === '/accounts/quota-refresh/demo-simulated-batch' && method === 'GET') {
    const next = demoBulkJob.results.find(r => r.status === 'queued');
    if (next) { const index = demo.accounts.findIndex(a => a.id === next.accountId); next.status = 'updated'; next.reason = null; next.quota = demoUsage(index); demo.accounts[index].quota = next.quota; demoBulkJob.updated++; demoBulkJob.completed++; }
    if (demoBulkJob.completed === demoBulkJob.total) { demoBulkJob.status = 'completed'; demoBulkJob.finishedAt = new Date().toISOString(); }
    return { job: clone(demoBulkJob) };
  }
  if (method === 'GET') {
    if (path === '/session') return { authenticated: true, csrf: 'demo-csrf-not-a-real-session' };
    if (path === '/overview') { syncDemoState(); const { keys, prefixCache, ...overview } = demo; const { accounts: _pcAccounts, ...pcSummary } = prefixCache || {}; return clone({ ...overview, prefixCache: pcSummary }); }
    if (path === '/accounts') { syncDemoState(); return { accounts: clone(demo.accounts) }; }
    if (path === '/keys') return { keys: demo.keys.filter(k => !k.revokedAt).map(({ secret: _secret, ...rest }) => clone(rest)) };
    if (path === '/prefix-cache') return clone(demo.prefixCache);
    if (path === '/settings') return clone(demo.settings);
    if (path === '/diagnostics') { syncDemoState(); return { demo: true, version: demo.version, mode: demo.mode, toolProtocol: demo.toolProtocol, ready: demo.ready, metrics: clone(demo.metrics), modelTelemetry: clone(demo.modelTelemetry), accountCounts: { total: demo.accounts.length, ready: demo.accounts.filter(accountRoutingEligible).length }, settings: clone(demo.settings) }; }
  }
  const audit = (action, target) => demo.audit.unshift({ id: `audit_demo_${demo.audit.length + 1}`, at: new Date().toISOString(), action, target });
  if (path === '/logout') return {};
  if (path === '/accounts/login') return { flowId: 'demo-flow-no-authorization', authorizationUrl: null, expiresAt: null };
  const termsMatch = /^\/accounts\/([^/]+)\/terms\/accept$/.exec(path);
  if (termsMatch && method === 'POST') {
    const a = demo.accounts.find(a => a.id === decodeURIComponent(termsMatch[1]));
    if (!a) throw { code: 'ACCOUNT_NOT_FOUND', status: 404 };
    if (data?.confirmed !== true) throw { code: 'CONFIRMATION_REQUIRED', status: 400 };
    if (a.authenticationStatus !== 'signed_in') throw { code: 'ACCOUNT_LOGIN_REQUIRED', status: 409 };
    a.terms = { status: 'accepted', acceptedAt: new Date().toISOString(), version: 1 }; audit('account.terms.accepted', a.id); return { terms: clone(a.terms), generationRequests: 0 };
  }
  const convCountMatch = /^\/accounts\/([^/]+)\/conversations\/count$/.exec(path);
  if (convCountMatch && method === 'POST') {
    const a = demo.accounts.find(a => a.id === decodeURIComponent(convCountMatch[1]));
    if (!a) throw { code: 'ACCOUNT_NOT_FOUND', status: 404 };
    return { ok: true, count: a.id === 'acct_primary' ? 7 : 2, truncated: false, code: null };
  }
  const convClearMatch = /^\/accounts\/([^/]+)\/conversations\/clear-all$/.exec(path);
  if (convClearMatch && method === 'POST') {
    const a = demo.accounts.find(a => a.id === decodeURIComponent(convClearMatch[1]));
    if (!a) throw { code: 'ACCOUNT_NOT_FOUND', status: 404 };
    if (data?.confirmed !== true) throw { code: 'CONFIRMATION_REQUIRED', status: 400 };
    const discovered = a.id === 'acct_primary' ? 7 : 2;
    audit('conversations.cleared', a.id);
    return { ok: true, discovered, attempted: discovered, deleted: discovered, skippedActive: 0, failed: 0, remaining: 0, verified: true, truncated: false, code: null };
  }
  if (path.startsWith('/accounts/')) {
    const id = decodeURIComponent(path.slice('/accounts/'.length));
    const a = demo.accounts.find(a => a.id === id);
    if (!a) throw { code: 'ACCOUNT_NOT_FOUND', status: 404 };
    if (method === 'PATCH') {
      Object.assign(a, data);
      if (typeof data?.enabled === 'boolean') a.status = data.enabled ? (a.authenticationStatus === 'auth_error' ? 'auth_error' : a.authenticationStatus === 'signed_in' ? 'ready' : 'login_required') : 'disabled';
      syncDemoState();
      audit('account.updated', id);
    } else if (method === 'DELETE') {
      demo.accounts = demo.accounts.filter(a => a.id !== id);
      syncDemoState();
      audit('account.removed', id);
    }
    return {};
  }
  if (path === '/keys' && method === 'POST') { const id = `key_demo_${Date.now()}`, secret = 'DEMO_ONLY_NOT_A_REAL_KEY_7a4e9f2b'; demo.keys.push({ id, label: data.label, secret, preview: 'DEMO_O••••••9f2b', copyable: true, createdAt: new Date().toISOString(), lastUsedAt: null, revokedAt: null }); demo.keyCount++; audit('key.created', data.label); return { id, label: data.label, key: secret, preview: 'DEMO_O••••••9f2b', copyable: true }; }
  const keyReveal = /^\/keys\/([^/]+)\/reveal$/.exec(path);
  if (keyReveal && method === 'POST') { const id = decodeURIComponent(keyReveal[1]), key = demo.keys.find(k => k.id === id && !k.revokedAt); if (!key) throw { code: 'KEY_NOT_FOUND', status: 404 }; if (!key.secret) throw { code: 'KEY_SECRET_UNAVAILABLE', status: 409 }; audit('key.revealed', key.label); return { id: key.id, label: key.label, key: key.secret }; }
  if (path.startsWith('/keys/') && method === 'DELETE') { const id = decodeURIComponent(path.slice('/keys/'.length)); const key = demo.keys.find(k => k.id === id); if (!key) throw { code: 'KEY_NOT_FOUND', status: 404 }; key.revokedAt = new Date().toISOString(); delete key.secret; demo.keyCount--; audit('key.revoked', key.label); return {}; }
  if (path === '/prefix-cache/clear' && method === 'POST') {
    const pc = demo.prefixCache;
    if (data?.scope === 'all') {
      const cleared = pc.entries;
      pc.entries = 0; pc.available = 0; pc.leased = 0;
      pc.accounts = pc.accounts.map(a => ({ ...a, entries: 0, available: 0, leased: 0, turns: 0 }));
      audit('prefix_cache.cleared', 'all');
      return { ok: true, scope: 'all', cleared, prefixCache: clone(pc) };
    }
    if (data?.scope === 'account' && typeof data.accountId === 'string') {
      const target = pc.accounts.find(a => a.accountId === data.accountId);
      if (!target) throw { code: 'ACCOUNT_NOT_FOUND', status: 404 };
      const cleared = target.entries;
      target.entries = 0; target.available = 0; target.leased = 0; target.turns = 0;
      pc.entries = pc.accounts.reduce((sum, a) => sum + a.entries, 0);
      pc.available = pc.accounts.reduce((sum, a) => sum + a.available, 0);
      pc.leased = pc.accounts.reduce((sum, a) => sum + a.leased, 0);
      audit('prefix_cache.cleared', data.accountId);
      return { ok: true, scope: 'account', accountId: data.accountId, cleared, prefixCache: clone(pc) };
    }
    throw { code: 'INVALID_PREFIX_CACHE_CLEAR', status: 400 };
  }
  if (path === '/settings' && method === 'PATCH') { Object.assign(demo.settings, data); if (data?.prefixCacheEnabled === false && demo.prefixCache) { demo.prefixCache.enabled = false; demo.prefixCache.entries = 0; demo.prefixCache.available = 0; demo.prefixCache.leased = 0; demo.prefixCache.accounts = demo.prefixCache.accounts.map(a => ({ ...a, entries: 0, available: 0, leased: 0, turns: 0 })); } else if (data?.prefixCacheEnabled === true && demo.prefixCache) { demo.prefixCache.enabled = true; } audit('settings.updated', 'runtime'); return clone(demo.settings); }
  if (path === '/playground' && method === 'POST') return { model: data.model, choices: [{ message: { role: 'assistant', content: L('The demo is working. This is a fixed synthetic response, not model output. Your message was not sent to a provider.', '示範運作正常。這是固定的合成回應，並非模型輸出。你的訊息沒有發送至供應商。') }, finish_reason: 'stop' }] };
  throw { code: 'DEMO_ONLY' };
}
async function boot() {
  applyPreferences(); applyRouteFromHash();
  if (DEMO) { S.authenticated = true; S.csrf = 'demo-csrf-not-a-real-session'; render(); await refresh(); return; }
  render();
  S.authRequired = true;
  try { const session = await api('/session'); if (session.authenticated === true && typeof session.csrf === 'string' && session.csrf) { S.authenticated = true; S.authRequired = session.authRequired !== false; S.csrf = session.csrf; S.loginError = ''; applyRouteFromHash(); render(); await refresh(); } }
  catch (error) { if (error.status !== 401) S.loginError = safeError(error); else S.loginError = ''; }
  finally { S.checkingSession = false; if (!S.authenticated) render(); }
}
boot();
