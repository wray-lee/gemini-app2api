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

export const ACCOUNT_APP_LOCALES = Object.freeze(['en', 'zh-HK', 'zh-CN']);

export function resolveAccountAppLocale(rawLocale) {
  if (typeof rawLocale !== 'string') return 'en';
  const cleaned = rawLocale.trim().split(/[.@]/)[0].trim().toLowerCase();
  if (!cleaned) return 'en';
  const parts = cleaned.split(/[-_]+/).filter(Boolean);
  if (parts[0] !== 'zh') return 'en';
  if (parts.length === 1) return 'zh-CN';
  // Explicit script wins over region (e.g. zh-Hant-CN -> zh-HK, zh-Hans-HK -> zh-CN).
  if (parts.includes('hant')) return 'zh-HK';
  if (parts.includes('hans')) return 'zh-CN';
  // Reject non-Han scripts such as zh-Latn.
  if (parts.slice(1).some((p) => /^[a-z]{4}$/.test(p))) return 'en';
  if (parts.includes('hk') || parts.includes('tw') || parts.includes('mo')) return 'zh-HK';
  if (parts.includes('cn') || parts.includes('sg')) return 'zh-CN';
  return 'en';
}

export const ACCOUNT_APP_I18N = Object.freeze({
  updateTitle: { en: 'Bridge runtime updates', 'zh-HK': 'Bridge 版本更新', 'zh-CN': 'Bridge 版本更新' },
  checkVersion: { en: 'Check npm', 'zh-HK': '檢查更新', 'zh-CN': '检查更新' },
  versionChecking: { en: 'Checking…', 'zh-HK': '檢查中…', 'zh-CN': '检查中…' },
  versionNew: { en: 'Update available: {current} → {latest}', 'zh-HK': '有新版本：{current} → {latest}', 'zh-CN': '有新版本：{current} → {latest}' },
  versionCurrent: { en: 'Installed: {current} · Latest: {latest}', 'zh-HK': '目前版本：{current} · 最新版本：{latest}', 'zh-CN': '当前版本：{current} · 最新版本：{latest}' },
  versionOffline: { en: 'Could not check npm.', 'zh-HK': '未能從 npm 取得版本資料。', 'zh-CN': '无法从 npm 获取版本信息。' },
  versionGuide: { en: 'Checks mcp-gemini-app, not the Antigravity plugin. To use the latest runtime, set the npx package to mcp-gemini-app@latest and restart the MCP server when idle.', 'zh-HK': '只檢查 mcp-gemini-app，不包括 Antigravity 插件。若使用 npx，可將套件名稱改為 mcp-gemini-app@latest，等工作完成後再重啟 MCP 伺服器。', 'zh-CN': '只检查 mcp-gemini-app，不包括 Antigravity 插件。使用 npx 时，可将包名改为 mcp-gemini-app@latest，等任务完成后再重启 MCP 服务器。' },
  updateNotes: { en: 'Release notes', 'zh-HK': '版本說明', 'zh-CN': '版本说明' },
  copyPackage: { en: 'Copy package name', 'zh-HK': '複製套件名稱', 'zh-CN': '复制包名' },
  packageCopied: { en: 'Copied', 'zh-HK': '已複製', 'zh-CN': '已复制' },
  headerSubtitle: Object.freeze({
    en: 'OAuth HTTP/2 · Separate Gemini App quota',
    'zh-HK': 'OAuth HTTP/2 · 獨立 Gemini App 額度',
    'zh-CN': 'OAuth HTTP/2 · 独立 Gemini App 额度',
  }),
  langSwitchLabel: Object.freeze({
    en: 'Language',
    'zh-HK': '語言',
    'zh-CN': '语言',
  }),
  pillFinishingSignIn: Object.freeze({
    en: 'Finishing sign-in…',
    'zh-HK': '正在完成登入…',
    'zh-CN': '正在完成登录…',
  }),
  pillSigningIn: Object.freeze({
    en: 'Signing in…',
    'zh-HK': '登入中…',
    'zh-CN': '登录中…',
  }),
  pillSignedIn: Object.freeze({
    en: 'Signed in',
    'zh-HK': '已登入',
    'zh-CN': '已登录',
  }),
  pillNotSignedIn: Object.freeze({
    en: 'Not signed in',
    'zh-HK': '未登入',
    'zh-CN': '未登录',
  }),
  checkingAccountStatus: Object.freeze({
    en: 'Checking Gemini App account status…',
    'zh-HK': '正在檢查 Gemini App 帳號狀態…',
    'zh-CN': '正在检查 Gemini App 账号状态…',
  }),
  exchangingToken: Object.freeze({
    en: 'Exchanging scoped Gemini token…',
    'zh-HK': '正在換取 Gemini 授權權杖…',
    'zh-CN': '正在换取 Gemini 授权令牌…',
  }),
  chooseOpenSignIn: Object.freeze({
    en: 'Choose how to open Google sign-in',
    'zh-HK': '選擇開啟 Google 登入的方式',
    'zh-CN': '选择打开 Google 登录的方式',
  }),
  finalizingDesc: Object.freeze({
    en: 'Almost done. Verifying subscription tier and saving local credentials.',
    'zh-HK': '即將完成，正在驗證訂閱方案並儲存本機憑證。',
    'zh-CN': '即将完成，正在验证订阅方案并保存本地凭据。',
  }),
  pendingDesc: Object.freeze({
    en: 'Open in your default browser or copy the link to paste into another browser profile. This panel updates automatically once sign-in completes.',
    'zh-HK': '可直接在預設瀏覽器中開啟，或複製連結貼至其他瀏覽器設定檔。登入完成後此面板會自動更新。',
    'zh-CN': '可在默认浏览器中打开，或复制链接粘贴到其他浏览器配置文件。登录完成后此面板会自动更新。',
  }),
  openGoogleSignIn: Object.freeze({
    en: 'Open Google Sign-In',
    'zh-HK': '開啟 Google 登入',
    'zh-CN': '打开 Google 登录',
  }),
  copyLink: Object.freeze({
    en: 'Copy Link',
    'zh-HK': '複製連結',
    'zh-CN': '复制链接',
  }),
  copied: Object.freeze({
    en: 'Copied',
    'zh-HK': '已複製',
    'zh-CN': '已复制',
  }),
  cancel: Object.freeze({
    en: 'Cancel',
    'zh-HK': '取消',
    'zh-CN': '取消',
  }),
  headlessCallbackSummary: Object.freeze({
    en: 'Headless / SSH? Paste localhost redirect URL',
    'zh-HK': '無頭環境 / SSH？貼上 localhost 回呼網址',
    'zh-CN': '无头环境 / SSH？粘贴 localhost 回调 URL',
  }),
  submit: Object.freeze({
    en: 'Submit',
    'zh-HK': '提交',
    'zh-CN': '提交',
  }),
  manualCopyAriaLabel: Object.freeze({
    en: 'Google sign-in URL',
    'zh-HK': 'Google 登入網址',
    'zh-CN': 'Google 登录链接',
  }),
  signedOutIntro: Object.freeze({
    en: 'Sign in with your Google account to use Gemini App quota (Neon, Carbon, Helium, Google Search, Nano Banana image generation, Lyria music, Veo video/GIF, and YouTube analysis) from Antigravity.',
    'zh-HK': '登入您的 Google 帳號，即可在 Antigravity 中使用 Gemini App 額度（Neon、Carbon、Helium、Google 搜尋、Nano Banana 圖片生成、Lyria 音樂、Veo 影片/GIF 與 YouTube 分析）。',
    'zh-CN': '登录你的 Google 账号，即可在 Antigravity 中使用 Gemini App 额度（Neon、Carbon、Helium、Google 搜索、Nano Banana 生图、Lyria 音乐、Veo 视频/GIF 与 YouTube 分析）。',
  }),
  acceptTermsCheckbox: Object.freeze({
    en: 'Accept Gemini ToS (off: sign in only; you can accept later from the Account card or the official Gemini App).',
    'zh-HK': '同時接受 Gemini 服務條款（未勾選則僅登入；之後可隨時在帳號卡片或官方 Gemini App 中接受）。',
    'zh-CN': '同时接受 Gemini 服务条款（不勾选仅登录；之后可随时在账号卡片或官方 Gemini App 中接受）。',
  }),
  startingSignIn: Object.freeze({
    en: 'Starting…',
    'zh-HK': '正在啟動…',
    'zh-CN': '正在启动…',
  }),
  signInWithGoogle: Object.freeze({
    en: 'Sign in with Google',
    'zh-HK': '以 Google 登入',
    'zh-CN': '使用 Google 登录',
  }),
  accountSection: Object.freeze({
    en: 'Account',
    'zh-HK': '帳號',
    'zh-CN': '账号',
  }),
  externalAuthBadge: Object.freeze({
    en: 'External auth',
    'zh-HK': '外部憑證',
    'zh-CN': '外部凭据',
  }),
  signedInEmailUnavailable: Object.freeze({
    en: 'Signed in (email unavailable)',
    'zh-HK': '已登入（無法取得電郵）',
    'zh-CN': '已登录（无法获取邮箱）',
  }),
  unconfirmedTier: Object.freeze({
    en: 'Unconfirmed tier',
    'zh-HK': '未確認方案',
    'zh-CN': '未确认方案',
  }),
  externalAuthBanner: Object.freeze({
    en: 'Using a read-only external auth file (GEMINI_MCP_AUTH_PATH). Sign-in and sign-out are managed externally.',
    'zh-HK': '目前使用唯讀外部憑證檔（GEMINI_MCP_AUTH_PATH），登入與登出需由外部管理。',
    'zh-CN': '当前使用只读外部凭据文件（GEMINI_MCP_AUTH_PATH），登录与退出需在外部管理。',
  }),
  confirmSignOut: Object.freeze({
    en: 'Confirm Sign Out',
    'zh-HK': '確認登出',
    'zh-CN': '确认退出登录',
  }),
  signOut: Object.freeze({
    en: 'Sign Out',
    'zh-HK': '登出',
    'zh-CN': '退出登录',
  }),
  keepSignedIn: Object.freeze({
    en: 'Keep Signed In',
    'zh-HK': '保持登入',
    'zh-CN': '保持登录',
  }),
  geminiTermsLabel: Object.freeze({
    en: 'Gemini terms',
    'zh-HK': 'Gemini 條款',
    'zh-CN': 'Gemini 条款',
  }),
  termsAcceptedVersion: Object.freeze({
    en: 'Acceptance recorded (v{version})',
    'zh-HK': '已記錄接受（v{version}）',
    'zh-CN': '已记录接受（v{version}）',
  }),
  termsAcceptedPlain: Object.freeze({
    en: 'Acceptance recorded',
    'zh-HK': '已記錄接受',
    'zh-CN': '已记录接受',
  }),
  termsSummaryOptional: Object.freeze({
    en: 'Troubleshooting & Gemini Terms (optional)',
    'zh-HK': '疑難排解與 Gemini 條款（可選）',
    'zh-CN': '故障排查与 Gemini 条款（可选）',
  }),
  termsNotConfirmedDesc: Object.freeze({
    en: 'If Gemini already works with this account, no action is needed. Local acceptance record unavailable (not confirmed locally).',
    'zh-HK': '若此帳號已可正常使用 Gemini，則無需任何操作。本機暫無條款接受紀錄。',
    'zh-CN': '如果该账号已经可以正常使用 Gemini，则无需任何操作。本地暂无条款接受记录。',
  }),
  confirmAcceptTerms: Object.freeze({
    en: 'I agree · accept terms',
    'zh-HK': '我同意 · 接受條款',
    'zh-CN': '我同意 · 接受条款',
  }),
  acceptTermsBtn: Object.freeze({
    en: 'Accept terms',
    'zh-HK': '接受條款',
    'zh-CN': '接受条款',
  }),
  toolRoutingSection: Object.freeze({
    en: 'Tool Routing',
    'zh-HK': '工具路由',
    'zh-CN': '工具路由',
  }),
  profileBadge: Object.freeze({
    en: 'profile: {profile}',
    'zh-HK': '設定檔：{profile}',
    'zh-CN': '配置档：{profile}',
  }),
  settingsUnreadable: Object.freeze({
    en: 'Settings file is unreadable. Reset settings to restore defaults.',
    'zh-HK': '設定檔無法讀取，請重設設定以還原預設值。',
    'zh-CN': '配置文件无法读取，请重置设置以恢复默认值。',
  }),
  resetSettings: Object.freeze({
    en: 'Reset Settings',
    'zh-HK': '重設設定',
    'zh-CN': '重置设置',
  }),
  toolRoutingFoot: Object.freeze({
    en: 'When ON, ask Antigravity normally to generate images, music, or videos/GIFs, search the web, or summarize YouTube links; it routes through your Gemini App quota automatically. Turn OFF to use built-in tools.',
    'zh-HK': '開啟後，日常直接請 Antigravity 生成圖片、音樂、影片/GIF、搜尋網頁或摘要 YouTube，即會自動使用您的 Gemini App 額度；關閉則改回內建工具。',
    'zh-CN': '开启后，平时直接让 Antigravity 生图、生成音乐、生成视频/GIF、网页搜索或总结 YouTube，即自动走你的 Gemini App 额度；关闭则回退内置工具。',
  }),
  featureImageLabel: Object.freeze({
    en: 'Image Generation (Nano Banana)',
    'zh-HK': '圖片生成（Nano Banana）',
    'zh-CN': '图像生成（Nano Banana）',
  }),
  featureImageDesc: Object.freeze({
    en: 'Use Gemini App instead of built-in image-generator for creating and editing images.',
    'zh-HK': '使用 Gemini App 取代內建圖片生成工具進行圖片生成與編輯。',
    'zh-CN': '使用 Gemini App 替代内置生图工具进行图像生成与编辑。',
  }),
  featureMusicLabel: Object.freeze({
    en: 'Music Generation (Lyria)',
    'zh-HK': '音樂生成（Lyria）',
    'zh-CN': '音乐生成（Lyria）',
  }),
  featureMusicDesc: Object.freeze({
    en: 'Use Gemini App native Lyria 3.5 to generate full MP3/MP4 music tracks with album cover art.',
    'zh-HK': '使用 Gemini App 原生 Lyria 3.5 生成完整 MP3/MP4 音樂及專輯封面。',
    'zh-CN': '使用 Gemini App 原生 Lyria 3.5 生成完整 MP3/MP4 音乐及专辑封面。',
  }),
  featureVideoLabel: Object.freeze({
    en: 'Video & GIF Generation (Veo)',
    'zh-HK': '影片及 GIF 生成（Veo）',
    'zh-CN': '视频与 GIF 生成（Veo）',
  }),
  featureVideoDesc: Object.freeze({
    en: 'Use Gemini App native Veo to generate 16:9 / 9:16 MP4 videos with audio or animated GIFs (temporary chat; works even when History is off).',
    'zh-HK': '使用 Gemini App 原生 Veo 生成 16:9 / 9:16 含音訊 MP4 影片或動態 GIF（暫時對話模式，即使關閉對話記錄亦可使用）。',
    'zh-CN': '使用 Gemini App 原生 Veo 生成 16:9 / 9:16 带音频 MP4 视频或动态 GIF（临时对话模式，即使关闭对话记录也可使用）。',
  }),
  featureSearchLabel: Object.freeze({
    en: 'Google Search',
    'zh-HK': 'Google 搜尋',
    'zh-CN': 'Google 搜索',
  }),
  featureSearchDesc: Object.freeze({
    en: 'Use Gemini App instead of built-in web search for live search queries with citations.',
    'zh-HK': '使用 Gemini App 取代內建網頁搜尋，取得即時搜尋結果與來源引用。',
    'zh-CN': '使用 Gemini App 替代内置网页搜索，获取实时搜索结果与来源引用。',
  }),
  featureYoutubeLabel: Object.freeze({
    en: 'YouTube Summary',
    'zh-HK': 'YouTube 總結',
    'zh-CN': 'YouTube 总结',
  }),
  featureYoutubeDesc: Object.freeze({
    en: 'Opt-in: summarize public YouTube videos via Gemini App (non-temporary chat with best-effort cleanup; untrusted video content can carry prompt-injection risks when Workspace extensions are connected).',
    'zh-HK': '自選開啟：透過 Gemini App 總結公開 YouTube 影片（非暫時對話並盡力清理；連接 Workspace 擴充時不受信任影片內容可能存在提示詞注入風險）。',
    'zh-CN': '按需开启：通过 Gemini App 总结公开 YouTube 视频（非临时对话并尽力清理；连接 Workspace 扩展时不受信任的视频内容可能存在提示词注入风险）。',
  }),
  workerSection: Object.freeze({
    en: 'Worker Subagent',
    'zh-HK': 'Worker 子代理',
    'zh-CN': 'Worker 子代理',
  }),
  workerDefaultModel: Object.freeze({
    en: 'Default model',
    'zh-HK': '預設模型',
    'zh-CN': '默认模型',
  }),
  workerDefaultModelDesc: Object.freeze({
    en: 'Used when gemini-app-worker runs without an explicit model.',
    'zh-HK': '當 gemini-app-worker 未指定模型時預設使用。',
    'zh-CN': '当 gemini-app-worker 未指定模型时默认使用。',
  }),
  workerDefaultModelAria: Object.freeze({
    en: 'Worker subagent default model',
    'zh-HK': 'Worker 子代理預設模型',
    'zh-CN': 'Worker 子代理默认模型',
  }),
  workerAutoByPlan: Object.freeze({
    en: 'Auto (by plan)',
    'zh-HK': '自動（按方案）',
    'zh-CN': '自动（按方案）',
  }),
  workerAutoByPlanResolved: Object.freeze({
    en: 'Auto (by plan: {model})',
    'zh-HK': '自動（按方案：{model}）',
    'zh-CN': '自动（按方案：{model}）',
  }),
  workerModelUnavailableOpt: Object.freeze({
    en: '{model} (unavailable on this plan)',
    'zh-HK': '{model}（目前方案不適用）',
    'zh-CN': '{model}（当前方案不可用）',
  }),
  workerModelFallbackNote: Object.freeze({
    en: 'Saved model "{saved}" is unavailable on {tier}; currently falling back to {fallback}.',
    'zh-HK': '已儲存模型「{saved}」在 {tier} 不適用，目前暫時回退至 {fallback}。',
    'zh-CN': '已保存模型“{saved}”在 {tier} 中不可用，当前回退至 {fallback}。',
  }),
  thisPlan: Object.freeze({
    en: 'this plan',
    'zh-HK': '目前方案',
    'zh-CN': '当前方案',
  }),
  usageAndModelsSection: Object.freeze({
    en: 'Usage & Models',
    'zh-HK': '額度與模型',
    'zh-CN': '额度与模型',
  }),
  refreshing: Object.freeze({
    en: 'Refreshing…',
    'zh-HK': '重新整理中…',
    'zh-CN': '刷新中…',
  }),
  refresh: Object.freeze({
    en: 'Refresh',
    'zh-HK': '重新整理',
    'zh-CN': '刷新',
  }),
  availableModelsSummary: Object.freeze({
    en: 'Available models ({count})',
    'zh-HK': '可用模型（{count}）',
    'zh-CN': '可用模型（{count}）',
  }),
  tierNotConfirmedDesc: Object.freeze({
    en: 'Subscription tier not yet confirmed. Click Refresh to detect eligible models.',
    'zh-HK': '訂閱方案尚未確認，按「重新整理」即可偵測可用模型。',
    'zh-CN': '订阅方案尚未确认，点击“刷新”即可检测可用模型。',
  }),
  clickRefreshQuota: Object.freeze({
    en: 'Click Refresh to fetch live Google Gemini rolling usage windows.',
    'zh-HK': '按「重新整理」即可讀取即時 Google Gemini 滾動額度視窗。',
    'zh-CN': '点击“刷新”即可获取实时 Google Gemini 滚动额度窗口。',
  }),
  quotaUsageWindow: Object.freeze({
    en: 'Usage window',
    'zh-HK': '使用視窗',
    'zh-CN': '使用窗口',
  }),
  quotaPercentLeft: Object.freeze({
    en: '{pct}% left',
    'zh-HK': '剩餘 {pct}%',
    'zh-CN': '剩余 {pct}%',
  }),
  quotaResets: Object.freeze({
    en: 'resets {reset}',
    'zh-HK': '重置於 {reset}',
    'zh-CN': '重置于 {reset}',
  }),
  quotaAvailable: Object.freeze({
    en: 'Available',
    'zh-HK': '可用',
    'zh-CN': '可用',
  }),
  footerNote: Object.freeze({
    en: 'Official Google OAuth + native HTTP/2. Zero browser cookies or Keychain scraping. Unofficial interoperability tool.',
    'zh-HK': '官方 Google OAuth + 原生 HTTP/2，絕不讀取瀏覽器 Cookie 或鑰匙圈。非官方互通工具。',
    'zh-CN': '官方 Google OAuth + 原生 HTTP/2，不读取浏览器 Cookie 或钥匙串。非官方互通工具。',
  }),
  bannerSignedInAs: Object.freeze({
    en: 'Signed in as {email}.',
    'zh-HK': '已登入為 {email}。',
    'zh-CN': '已登录为 {email}。',
  }),
  bannerSignedIn: Object.freeze({
    en: 'Signed in to Google Gemini.',
    'zh-HK': '已登入 Google Gemini。',
    'zh-CN': '已登录 Google Gemini。',
  }),
  bannerOperationFailed: Object.freeze({
    en: 'Operation failed',
    'zh-HK': '操作失敗',
    'zh-CN': '操作失败',
  }),
  bannerRequestFailed: Object.freeze({
    en: 'Request failed',
    'zh-HK': '請求失敗',
    'zh-CN': '请求失败',
  }),
  bannerOperationCancelled: Object.freeze({
    en: 'Operation was cancelled.',
    'zh-HK': '操作已取消。',
    'zh-CN': '操作已取消。',
  }),
  bannerUntrustedOpenUrl: Object.freeze({
    en: 'Refused to open an untrusted sign-in URL.',
    'zh-HK': '已拒絕開啟不受信任的登入網址。',
    'zh-CN': '已拒绝打开不受信任的登录链接。',
  }),
  bannerBrowserDidNotOpen: Object.freeze({
    en: 'Browser did not auto-open. Click "Copy Link" below and open it in your browser.',
    'zh-HK': '瀏覽器未自動開啟，請點擊下方「複製連結」並在瀏覽器中開啟。',
    'zh-CN': '浏览器未自动打开，请点击下方“复制链接”并在浏览器中打开。',
  }),
  bannerUntrustedCopyUrl: Object.freeze({
    en: 'Refused to copy an untrusted sign-in URL.',
    'zh-HK': '已拒絕複製不受信任的登入網址。',
    'zh-CN': '已拒绝复制不受信任的登录链接。',
  }),
  bannerUrlCopied: Object.freeze({
    en: 'Sign-in URL copied to clipboard.',
    'zh-HK': '已複製登入連結至剪貼簿。',
    'zh-CN': '已复制登录链接到剪贴板。',
  }),
  bannerClipboardBlocked: Object.freeze({
    en: 'Clipboard access is blocked here. Select and copy the sign-in URL below.',
    'zh-HK': '目前環境已封鎖剪貼簿存取，請直接選取並複製下方的登入網址。',
    'zh-CN': '当前环境已限制剪贴板访问，请直接选中并复制下方登录链接。',
  }),
  bannerLoadStatusFailed: Object.freeze({
    en: 'Could not load account status.',
    'zh-HK': '無法載入帳號狀態。',
    'zh-CN': '无法加载账号状态。',
  }),
  bannerHostConnectFailed: Object.freeze({
    en: 'Failed to connect to host: {detail}',
    'zh-HK': '無法連線到宿主環境：{detail}',
    'zh-CN': '无法连接到宿主环境：{detail}',
  }),
  unknownError: Object.freeze({
    en: 'unknown error',
    'zh-HK': '未知錯誤',
    'zh-CN': '未知错误',
  }),
  headerSubtitleGateway: Object.freeze({
    en: 'Gateway Mode · Multi-account pool & failover',
    'zh-HK': 'Gateway 模式 · 多帳號池與自動故障轉移',
    'zh-CN': 'Gateway 模式 · 多账号池与自动故障转移',
  }),
  connectionModeLabel: Object.freeze({
    en: 'Connection Mode',
    'zh-HK': '連線模式',
    'zh-CN': '连接模式',
  }),
  modeDirectOAuth: Object.freeze({
    en: 'Direct OAuth',
    'zh-HK': '直連 OAuth',
    'zh-CN': '直连 OAuth',
  }),
  modeGateway: Object.freeze({
    en: 'Gateway',
    'zh-HK': 'Gateway',
    'zh-CN': 'Gateway',
  }),
  pillGatewayConnected: Object.freeze({
    en: 'Gateway connected',
    'zh-HK': 'Gateway 已連線',
    'zh-CN': 'Gateway 已连接',
  }),
  pillGatewayPoolNotReady: Object.freeze({
    en: 'Pool not ready',
    'zh-HK': '帳號池未就緒',
    'zh-CN': '账号池未就绪',
  }),
  pillGatewayError: Object.freeze({
    en: 'Connection error',
    'zh-HK': '連線錯誤',
    'zh-CN': '连接错误',
  }),
  pillGatewayConfigured: Object.freeze({
    en: 'Gateway configured',
    'zh-HK': '已設定 Gateway',
    'zh-CN': '已配置 Gateway',
  }),
  pillGatewayNotConfigured: Object.freeze({
    en: 'Not configured',
    'zh-HK': '尚未設定',
    'zh-CN': '未配置',
  }),
  gatewaySection: Object.freeze({
    en: 'Gateway Connection',
    'zh-HK': 'Gateway 連線',
    'zh-CN': 'Gateway 连接',
  }),
  gatewayTierAccounts: Object.freeze({
    en: '{count} acc',
    'zh-HK': '{count} 個帳號',
    'zh-CN': '{count} 个账号',
  }),
  gatewayTierAccountsPartial: Object.freeze({
    en: '{total} acc ({snaps} recorded)',
    'zh-HK': '{total} 個帳號（{snaps} 個已記錄）',
    'zh-CN': '{total} 个账号（{snaps} 个已记录）',
  }),
  gatewayTierNonPctSnapshot: Object.freeze({
    en: 'Quota snapshot recorded (inspect in Gateway /admin)',
    'zh-HK': '已記錄額度快照（請於 Gateway /admin 檢視詳情）',
    'zh-CN': '已记录额度快照（请在 Gateway /admin 查看详情）',
  }),
  gatewayTierAvgMin: Object.freeze({
    en: 'avg {avg}% · min {min}%',
    'zh-HK': '平均 {avg}% · 最低 {min}%',
    'zh-CN': '平均 {avg}% · 最低 {min}%',
  }),
  gatewayTierNoSnapshot: Object.freeze({
    en: 'No saved quota snapshot yet',
    'zh-HK': '尚未記錄額度快照',
    'zh-CN': '尚未记录额度快照',
  }),
  gatewayNoSnapshotsHint: Object.freeze({
    en: 'No quota snapshots recorded yet. Refresh accounts in Gateway /admin to view per-tier usage.',
    'zh-HK': '尚未記錄任何額度快照，請於 Gateway /admin 帳號頁重新整理後再檢視各方案用量。',
    'zh-CN': '尚未记录任何额度快照，请在 Gateway /admin 账号页刷新后再查看各方案用量。',
  }),
  workerAutoGatewayDefaultResolved: Object.freeze({
    en: 'Auto (Gateway: {model})',
    'zh-HK': '自動（Gateway：{model}）',
    'zh-CN': '自动（Gateway：{model}）',
  }),
  gatewayIntro: Object.freeze({
    en: 'Connect to a local or remote gemini-app2api Gateway to share its multi-account pool, automatic failover, and per-tier quota.',
    'zh-HK': '連線至本機或遠端 gemini-app2api Gateway，即可共用多帳號池、自動故障轉移與分方案額度。',
    'zh-CN': '连接到本地或远程 gemini-app2api Gateway，即可共享多账号池、自动故障转移与分方案额度。',
  }),
  gatewayUrlLabel: Object.freeze({
    en: 'Gateway URL',
    'zh-HK': 'Gateway 網址',
    'zh-CN': 'Gateway 地址',
  }),
  gatewayApiKeyLabel: Object.freeze({
    en: 'API Key',
    'zh-HK': 'API 金鑰',
    'zh-CN': 'API 密钥',
  }),
  gatewayApiKeySavedPlaceholder: Object.freeze({
    en: 'Saved ({mask}) — leave blank to keep',
    'zh-HK': '已儲存（{mask}）— 留空以保留現有金鑰',
    'zh-CN': '已保存（{mask}）— 留空以保留现有密钥',
  }),
  gatewayApiKeyOptionalPlaceholder: Object.freeze({
    en: 'Bearer API key (optional for keyless gateways)',
    'zh-HK': 'Bearer API 金鑰（無金鑰 Gateway 可留空）',
    'zh-CN': 'Bearer API 密钥（无密钥 Gateway 可留空）',
  }),
  gatewaySaveAndTest: Object.freeze({
    en: 'Save & Test',
    'zh-HK': '儲存並測試',
    'zh-CN': '保存并测试',
  }),
  gatewaySaving: Object.freeze({
    en: 'Connecting…',
    'zh-HK': '連線中…',
    'zh-CN': '连接中…',
  }),
  gatewayTestBtn: Object.freeze({
    en: 'Test',
    'zh-HK': '測試連線',
    'zh-CN': '测试连接',
  }),
  gatewayClearBtn: Object.freeze({
    en: 'Clear',
    'zh-HK': '清除',
    'zh-CN': '清除',
  }),
  gatewayClearKeyCheckbox: Object.freeze({
    en: 'Remove saved API key on save',
    'zh-HK': '儲存時移除已儲存的 API 金鑰',
    'zh-CN': '保存时移除已保存的 API 密钥',
  }),
  gatewayUrlRequired: Object.freeze({
    en: 'Enter a Gateway URL (for example http://127.0.0.1:18989).',
    'zh-HK': '請輸入 Gateway 網址（例如 http://127.0.0.1:18989）。',
    'zh-CN': '请输入 Gateway 地址（例如 http://127.0.0.1:18989）。',
  }),
  gatewayPoolSection: Object.freeze({
    en: 'Pool Status & Models',
    'zh-HK': '帳號池狀態與模型',
    'zh-CN': '账号池状态与模型',
  }),
  gatewayReadyLabel: Object.freeze({
    en: 'Pool ready',
    'zh-HK': '帳號池就緒',
    'zh-CN': '账号池就绪',
  }),
  gatewayReadyYes: Object.freeze({
    en: 'Yes',
    'zh-HK': '是',
    'zh-CN': '是',
  }),
  gatewayReadyNo: Object.freeze({
    en: 'No',
    'zh-HK': '否',
    'zh-CN': '否',
  }),
  gatewayAccountsLabel: Object.freeze({
    en: 'Eligible accounts',
    'zh-HK': '可用帳號',
    'zh-CN': '可用账号',
  }),
  gatewayAccountsValue: Object.freeze({
    en: '{eligible} / {total} total ({verified} verified)',
    'zh-HK': '{eligible} / 共 {total} 個（{verified} 個已驗證）',
    'zh-CN': '{eligible} / 共 {total} 个（{verified} 个已验证）',
  }),
  gatewayTiersLabel: Object.freeze({
    en: 'Subscription tiers',
    'zh-HK': '訂閱方案分佈',
    'zh-CN': '订阅方案分布',
  }),
  gatewayClickRefresh: Object.freeze({
    en: 'Click Test or Refresh to check Gateway connection and pool status.',
    'zh-HK': '點擊「測試連線」或「重新整理」以檢查 Gateway 連線與帳號池狀態。',
    'zh-CN': '点击“测试连接”或“刷新”以检查 Gateway 连接与账号池状态。',
  }),
  gatewayDirectPreservedHint: Object.freeze({
    en: 'Your Direct OAuth sign-in is kept intact — you can switch back anytime.',
    'zh-HK': '您的直連 OAuth 登入狀態仍會保留，隨時可切換返回。',
    'zh-CN': '你的直连 OAuth 登录状态仍会保留，随时可切换返回。',
  }),
  workerAutoGatewayDefault: Object.freeze({
    en: 'Auto (Gateway default)',
    'zh-HK': '自動（依 Gateway 預設）',
    'zh-CN': '自动（按 Gateway 默认）',
  }),
  footerNoteGateway: Object.freeze({
    en: 'Gateway mode forwards requests to your configured Gateway (/v1/* & optional /mcp quota). Credentials stay on the Gateway.',
    'zh-HK': 'Gateway 模式會將請求轉發至您設定的 Gateway（/v1/* 與選用 /mcp 額度查詢），Google 憑證僅保留於 Gateway 端。',
    'zh-CN': 'Gateway 模式会将请求转发至你配置的 Gateway（/v1/* 与可选 /mcp 额度查询），Google 凭据仅保留在 Gateway 端。',
  }),
  privacyCardTitle: Object.freeze({
    en: 'Chat privacy & Gemini History',
    'zh-HK': '對話私隱與 Gemini 記錄',
    'zh-CN': '对话隐私与 Gemini 历史记录',
  }),
  privacyNoticeHeadline: Object.freeze({
    en: 'Explicit models require Gemini History on',
    'zh-HK': '明確指定模型需要開啟 Gemini 記錄',
    'zh-CN': '明确指定模型需要开启 Gemini 历史记录',
  }),
  privacyNoticeBody: Object.freeze({
    en: 'Neon, Helium and Carbon — and YouTube summary — require Gemini History on and run as normal Gemini conversations, so prompts, code and tool results may be saved in this account. Prefer a dedicated Google account for coding agents. Auto, Search, Image, Music and Video use temporary chat.',
    'zh-HK': 'Neon、Helium、Carbon 與 YouTube 摘要需開啟 Gemini 記錄並以一般對話執行，提示詞、程式碼及工具結果可能會保存於此帳戶，建議使用專用 Google 帳戶；Auto、搜尋、圖片、音樂與影片使用暫時對話。',
    'zh-CN': 'Neon、Helium、Carbon 与 YouTube 摘要需开启 Gemini 历史记录并以普通对话运行，提示词、代码及工具结果可能保存于此账号，建议使用专用 Google 账号；Auto、搜索、图片、音乐与视频使用临时对话。',
  }),
  privacyNoticeFoot: Object.freeze({
    en: 'If Gemini History is turned off, Google forces Auto model selection and explicit models / YouTube will fail. This panel never changes Google account settings automatically — History and Memory changes always require your explicit confirmation.',
    'zh-HK': '若關閉 Gemini 記錄，Google 會強制使用 Auto 模型，導致明確指定模型與 YouTube 摘要失敗。此面板不會自動更改 Google 帳戶設定，所有記錄或記憶變更均需您明確確認。',
    'zh-CN': '若关闭 Gemini 历史记录，Google 会强制使用 Auto 模型，导致明确指定模型与 YouTube 摘要失败。此面板不会自动更改 Google 账号设置，所有历史记录或记忆变更均需你明确确认。',
  }),
  historyGatewayHeadline: Object.freeze({
    en: 'Chats sent through the Gateway pool follow pool account settings',
    'zh-HK': '經 Gateway 帳號池發送的對話依帳號池設定執行',
    'zh-CN': '经 Gateway 账号池发送的对话按账号池设置运行',
  }),
  historyGatewayBody: Object.freeze({
    en: 'Explicit models (Neon, Helium, Carbon) require Gemini History on and run as ordinary Gemini chats on the pool accounts; Auto, Search, Image, Music and Video use temporary chat. Gateway mode keeps credentials on the Gateway, so this panel never queries a Google account — check account status in the Gateway Admin Panel → Accounts.',
    'zh-HK': '明確指定模型（Neon、Helium、Carbon）需帳號池開啟 Gemini 記錄並以普通對話執行；Auto、搜尋、圖片、音樂與影片使用暫時對話。Gateway 模式憑證留在 Gateway 端，此面板不會查詢 Google 帳戶，請在 Gateway Admin Panel → Accounts 查看狀態。',
    'zh-CN': '明确指定模型（Neon、Helium、Carbon）需账号池开启 Gemini 历史记录并以普通对话运行；Auto、搜索、图片、音乐与视频使用临时对话。Gateway 模式凭据留在 Gateway 端，此面板不会查询 Google 账号，请在 Gateway Admin Panel → Accounts 查看状态。',
  }),
  historyLabelNotChecked: Object.freeze({
    en: 'Not checked',
    'zh-HK': '未查詢',
    'zh-CN': '未查询',
  }),
  historyLabelOn: Object.freeze({
    en: 'History on',
    'zh-HK': '記錄已開啟',
    'zh-CN': '历史已开启',
  }),
  historyLabelOff: Object.freeze({
    en: 'History off',
    'zh-HK': '記錄已關閉',
    'zh-CN': '历史已关闭',
  }),
  historyLabelUnknown: Object.freeze({
    en: 'History unknown',
    'zh-HK': '記錄未能確認',
    'zh-CN': '历史未能确认',
  }),
  historyLastChecked: Object.freeze({
    en: 'Last checked: {time}',
    'zh-HK': '上次查詢：{time}',
    'zh-CN': '上次查询：{time}',
  }),
  historyStatusNotChecked: Object.freeze({
    en: 'History setting has not been checked yet. Nothing is queried automatically.',
    'zh-HK': '尚未查詢記錄設定，面板不會自動查詢。',
    'zh-CN': '尚未查询历史记录设置，面板不会自动查询。',
  }),
  historyOffTitle: Object.freeze({
    en: 'Gemini History is turned off',
    'zh-HK': 'Gemini 記錄已關閉',
    'zh-CN': 'Gemini 历史记录已关闭',
  }),
  historyOffWarning: Object.freeze({
    en: 'Google forces Auto model selection while Gemini History is off — explicit models (Neon, Helium, Carbon) and YouTube summary will fail until you turn History on below or at Google Gemini Activity.',
    'zh-HK': '關閉 Gemini 記錄時，Google 會強制使用 Auto 模型，導致明確指定模型（Neon、Helium、Carbon）與 YouTube 摘要失敗。可在下方一鍵開啟記錄，或前往 Google Gemini 活動記錄設定。',
    'zh-CN': '关闭 Gemini 历史记录时，Google 会强制使用 Auto 模型，导致明确指定模型（Neon、Helium、Carbon）与 YouTube 摘要失败。可在下方一键开启历史记录，或前往 Google Gemini 活动记录设置。',
  }),
  historyRowLabel: Object.freeze({
    en: 'Gemini History',
    'zh-HK': 'Gemini 記錄',
    'zh-CN': 'Gemini 历史记录',
  }),
  historyTurnOnBtn: Object.freeze({
    en: 'Turn on History',
    'zh-HK': '開啟記錄',
    'zh-CN': '开启历史记录',
  }),
  historyTurnOffBtn: Object.freeze({
    en: 'Turn off History',
    'zh-HK': '關閉記錄',
    'zh-CN': '关闭历史记录',
  }),
  historyConfirmTurnOn: Object.freeze({
    en: 'Confirm turn on',
    'zh-HK': '確認開啟',
    'zh-CN': '确认开启',
  }),
  historyConfirmTurnOff: Object.freeze({
    en: 'Confirm turn off',
    'zh-HK': '確認關閉',
    'zh-CN': '确认关闭',
  }),
  historyConfirmOnDesc: Object.freeze({
    en: 'Turns on Gemini History for this Google account so explicit models (Neon, Helium, Carbon) and YouTube summary work. Prompts and tool results may be saved in Gemini Activity.',
    'zh-HK': '為此 Google 帳戶開啟 Gemini 記錄，使明確指定模型（Neon、Helium、Carbon）與 YouTube 摘要可正常運作。提示詞與工具結果可能會保存於 Gemini 活動記錄。',
    'zh-CN': '为此 Google 账号开启 Gemini 历史记录，使明确指定模型（Neon、Helium、Carbon）与 YouTube 摘要正常运行。提示词与工具结果可能保存在 Gemini 活动记录中。',
  }),
  historyConfirmOffDesc: Object.freeze({
    en: 'Turns off Gemini History for this Google account. Google will force Auto model selection, so explicit models (Neon, Helium, Carbon) and YouTube summary will fail until turned back on.',
    'zh-HK': '為此 Google 帳戶關閉 Gemini 記錄。關閉後 Google 會強制使用 Auto 模型，明確指定模型（Neon、Helium、Carbon）與 YouTube 摘要將失敗，直到重新開啟。',
    'zh-CN': '为此 Google 账号关闭 Gemini 历史记录。关闭后 Google 会强制使用 Auto 模型，明确指定模型（Neon、Helium、Carbon）与 YouTube 摘要将失败，直到重新开启。',
  }),
  privacyRecheckBtn: Object.freeze({
    en: 'Re-check',
    'zh-HK': '重新檢查',
    'zh-CN': '重新检查',
  }),
  memoryOnTitle: Object.freeze({
    en: 'Gemini Memory is ON (strongly recommended to turn off)',
    'zh-HK': 'Gemini 記憶已開啟（強烈建議關閉）',
    'zh-CN': 'Gemini 记忆已开启（强烈建议关闭）',
  }),
  memoryOnWarning: Object.freeze({
    en: 'Gemini Memory (Settings → Personal Intelligence → Memory) learns from chats on this Google account and can contaminate all other conversations. Turn it off for API/coding use — existing chats are not deleted and explicit models continue working.',
    'zh-HK': 'Gemini 記憶（設定 → 個人化智能 → 記憶）會從此 Google 帳戶上的對話學習並污染其他所有對話。強烈建議在 API 與程式用途關閉；關閉不會刪除現有對話，明確模型亦可繼續正常運作。',
    'zh-CN': 'Gemini 记忆（设置 → 个性化智能 → 记忆）会从此 Google 账号上的对话学习并污染其他所有对话。强烈建议在 API 与编程用途关闭；关闭不会删除现有对话，明确模型也可继续正常运行。',
  }),
  memoryTurnOffBtn: Object.freeze({
    en: 'Turn off Memory',
    'zh-HK': '一鍵關閉記憶',
    'zh-CN': '一键关闭记忆',
  }),
  historyOpenActivityBtn: Object.freeze({
    en: 'Open Google Gemini Activity',
    'zh-HK': '開啟 Google Gemini 活動記錄',
    'zh-CN': '打开 Google Gemini 活动记录',
  }),
  historyOpenActivityFailed: Object.freeze({
    en: 'Could not open Google Gemini Activity. Visit https://myactivity.google.com/product/gemini manually.',
    'zh-HK': '未能開啟 Google Gemini 活動記錄，請手動前往 https://myactivity.google.com/product/gemini。',
    'zh-CN': '未能打开 Google Gemini 活动记录，请手动前往 https://myactivity.google.com/product/gemini。',
  }),
  privacyCheckIncompleteTitle: Object.freeze({
    en: 'Could not verify Gemini History / Memory',
    'zh-HK': '未能確認 Gemini 記錄／記憶狀態',
    'zh-CN': '未能确认 Gemini 历史记录／记忆状态',
  }),
  privacyCheckIncompleteBody: Object.freeze({
    en: 'One or more Google account privacy checks did not complete. Recheck to confirm History is ON and Memory is OFF.',
    'zh-HK': '部分 Google 帳戶私隱狀態檢查未完成。請重新檢查，以確認 Gemini 記錄已開啟且記憶已關閉。',
    'zh-CN': '部分 Google 账号隐私状态检查未完成。请重新检查，以确认 Gemini 历史记录已开启且记忆已关闭。',
  }),
});

const SERIALIZED_I18N = JSON.stringify(ACCOUNT_APP_I18N).replace(/<\//g, '<\\/');

const ACCOUNT_APP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Gemini App</title>
<style>
  :root {
    --bg: var(--color-background-primary, #ffffff);
    --bg-card: var(--color-background-secondary, #f6f7f9);
    --bg-subtle: var(--color-background-tertiary, #eef0f4);
    --fg: var(--color-text-primary, #17191c);
    --fg-muted: var(--color-text-secondary, #5a6270);
    --fg-faint: var(--color-text-tertiary, #7a8394);
    --border: var(--color-border-primary, #dfe3ea);
    --border-subtle: var(--color-border-secondary, #eceff4);
    --accent: var(--color-ring-primary, #2563eb);
    --ok-bg: var(--color-background-success, #e8f7ee);
    --ok-fg: var(--color-text-success, #157347);
    --warn-bg: var(--color-background-warning, #fef3c7);
    --warn-fg: var(--color-text-warning, #92400e);
    --err-bg: var(--color-background-danger, #fee2e2);
    --err-fg: var(--color-text-danger, #b91c1c);
    --info-bg: var(--color-background-info, #e0edff);
    --info-fg: var(--color-text-info, #1d4ed8);
    --font: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
    --radius: 12px;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: var(--color-background-primary, #14161a);
      --bg-card: var(--color-background-secondary, #1c1f26);
      --bg-subtle: var(--color-background-tertiary, #252932);
      --fg: var(--color-text-primary, #f1f3f7);
      --fg-muted: var(--color-text-secondary, #9aa3b2);
      --fg-faint: var(--color-text-tertiary, #737c8c);
      --border: var(--color-border-primary, #2e3440);
      --border-subtle: var(--color-border-secondary, #242933);
      --accent: var(--color-ring-primary, #60a5fa);
      --ok-bg: var(--color-background-success, rgba(22, 163, 74, 0.18));
      --ok-fg: var(--color-text-success, #4ade80);
      --warn-bg: var(--color-background-warning, rgba(217, 119, 6, 0.2));
      --warn-fg: var(--color-text-warning, #fbbf24);
      --err-bg: var(--color-background-danger, rgba(220, 38, 38, 0.2));
      --err-fg: var(--color-text-danger, #f87171);
      --info-bg: var(--color-background-info, rgba(59, 130, 246, 0.2));
      --info-fg: var(--color-text-info, #93c5fd);
    }
  }
  :root[data-theme="dark"] {
    --bg: var(--color-background-primary, #14161a);
    --bg-card: var(--color-background-secondary, #1c1f26);
    --bg-subtle: var(--color-background-tertiary, #252932);
    --fg: var(--color-text-primary, #f1f3f7);
    --fg-muted: var(--color-text-secondary, #9aa3b2);
    --fg-faint: var(--color-text-tertiary, #737c8c);
    --border: var(--color-border-primary, #2e3440);
    --border-subtle: var(--color-border-secondary, #242933);
    --accent: var(--color-ring-primary, #60a5fa);
    --ok-bg: var(--color-background-success, rgba(22, 163, 74, 0.18));
    --ok-fg: var(--color-text-success, #4ade80);
    --warn-bg: var(--color-background-warning, rgba(217, 119, 6, 0.2));
    --warn-fg: var(--color-text-warning, #fbbf24);
    --err-bg: var(--color-background-danger, rgba(220, 38, 38, 0.2));
    --err-fg: var(--color-text-danger, #f87171);
    --info-bg: var(--color-background-info, rgba(59, 130, 246, 0.2));
    --info-fg: var(--color-text-info, #93c5fd);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font);
    font-size: 13px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }
  .wrap {
    padding: 14px;
    max-width: 560px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
  }
  .header-right {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-left: auto;
  }
  .lang-switch {
    display: inline-flex;
    align-items: center;
    border: 1px solid var(--border);
    background: var(--bg-subtle);
    border-radius: 8px;
    padding: 2px;
    gap: 2px;
  }
  .lang-btn {
    border: none;
    background: transparent;
    color: var(--fg-muted);
    border-radius: 6px;
    padding: 2px 6px;
    font-size: 11px;
    font-weight: 600;
    line-height: 1.4;
    cursor: pointer;
  }
  .lang-btn:hover:not(:disabled) {
    color: var(--fg);
    border-color: transparent;
  }
  .lang-btn[aria-pressed="true"] {
    background: var(--bg);
    color: var(--fg);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  .logo {
    width: 40px;
    height: 40px;
    object-fit: contain;
    flex-shrink: 0;
  }
  .title { font-weight: 650; font-size: 14px; letter-spacing: -0.01em; }
  .subtitle { font-size: 11.5px; color: var(--fg-muted); }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 600;
    white-space: nowrap;
  }
  .pill.ok { background: var(--ok-bg); color: var(--ok-fg); }
  .pill.warn { background: var(--warn-bg); color: var(--warn-fg); }
  .pill.info { background: var(--info-bg); color: var(--info-fg); }
  .pill.muted { background: var(--bg-subtle); color: var(--fg-muted); }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
  .card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 13px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .section-title {
    font-size: 11.5px;
    font-weight: 650;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--fg-muted);
  }
  .banner {
    padding: 9px 11px;
    border-radius: 8px;
    font-size: 12px;
    line-height: 1.4;
    word-break: break-word;
  }
  .banner.err { background: var(--err-bg); color: var(--err-fg); }
  .banner.info { background: var(--info-bg); color: var(--info-fg); }
  .banner.ok { background: var(--ok-bg); color: var(--ok-fg); }
  .btn-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  button {
    appearance: none;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
    border-radius: 8px;
    padding: 7px 12px;
    font: inherit;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    transition: opacity 0.12s ease, border-color 0.12s ease;
  }
  button:hover:not(:disabled) { border-color: var(--accent); }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #ffffff; }
  button.primary:hover:not(:disabled) { opacity: 0.92; }
  button.danger { color: var(--err-fg); border-color: transparent; background: var(--err-bg); }
  button.sm { padding: 4px 9px; font-size: 11.5px; }
  .check-row {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    font-size: 12px;
    color: var(--fg-muted);
    cursor: pointer;
  }
  .check-row input { margin-top: 2px; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    padding: 3px 8px;
    border-radius: 6px;
    background: var(--bg-subtle);
    border: 1px solid var(--border-subtle);
    color: var(--fg);
  }
  .quota-list { display: flex; flex-direction: column; gap: 9px; }
  .quota-row { display: flex; flex-direction: column; gap: 4px; }
  .quota-meta {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 8px;
    font-size: 12px;
  }
  .quota-label { font-weight: 600; }
  .quota-val { color: var(--fg-muted); font-variant-numeric: tabular-nums; font-size: 11.5px; }
  .bar-track { height: 7px; border-radius: 999px; background: var(--bg-subtle); overflow: hidden; }
  .bar-fill { height: 100%; border-radius: 999px; background: var(--ok-fg); transition: width 0.25s ease; }
  .bar-fill.warn { background: var(--warn-fg); }
  .bar-fill.err { background: var(--err-fg); }
  details { border-top: 1px solid var(--border-subtle); padding-top: 8px; }
  summary { font-size: 12px; color: var(--fg-muted); cursor: pointer; user-select: none; }
  .input-row { display: flex; gap: 6px; margin-top: 8px; }
  input[type="text"],
  input[type="password"] {
    flex: 1;
    min-width: 0;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
    border-radius: 8px;
    padding: 6px 9px;
    font: inherit;
    font-size: 12px;
  }
  input[type="text"]:focus,
  input[type="password"]:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
  .mode-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding: 8px 11px;
    border-radius: var(--radius);
    background: var(--bg-card);
    border: 1px solid var(--border);
  }
  .mode-switch {
    display: inline-flex;
    align-items: center;
    border: 1px solid var(--border);
    background: var(--bg-subtle);
    border-radius: 8px;
    padding: 2px;
    gap: 2px;
  }
  .mode-btn {
    border: none;
    background: transparent;
    color: var(--fg-muted);
    border-radius: 6px;
    padding: 4px 10px;
    font-size: 11.5px;
    font-weight: 600;
    line-height: 1.35;
    cursor: pointer;
  }
  .mode-btn:hover:not(:disabled) {
    color: var(--fg);
    border-color: transparent;
  }
  .mode-btn[aria-pressed="true"] {
    background: var(--bg);
    color: var(--fg);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.14);
  }
  .field-group {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .field-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .field-label {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--fg-muted);
  }
  .gw-metrics {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .gw-metric-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 9px;
    border-radius: 8px;
    background: var(--bg);
    border: 1px solid var(--border-subtle);
    font-size: 12px;
  }
  .gw-metric-label { color: var(--fg-muted); font-weight: 500; }
  .gw-metric-val { font-weight: 600; color: var(--fg); font-variant-numeric: tabular-nums; text-align: right; }
  .tier-quota-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .tier-quota-group {
    display: flex;
    flex-direction: column;
    gap: 7px;
    padding: 8px 10px;
    border-radius: 9px;
    background: var(--bg);
    border: 1px solid var(--border-subtle);
  }
  .tier-quota-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
  }
  .tier-quota-name { font-weight: 650; color: var(--fg); }
  .foot { font-size: 11px; color: var(--fg-faint); line-height: 1.45; }
  .account-identity {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 10px;
    border-radius: 9px;
    background: var(--bg);
    border: 1px solid var(--border-subtle);
  }
  .account-email {
    font-size: 12.5px;
    font-weight: 650;
    color: var(--fg);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .account-email.muted {
    font-weight: 500;
    color: var(--fg-muted);
  }
  .spinner {
    width: 13px;
    height: 13px;
    border: 2px solid var(--border);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
    flex-shrink: 0;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  .feature-list { display: flex; flex-direction: column; gap: 10px; }
  .feature-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 10px;
    border-radius: 9px;
    background: var(--bg);
    border: 1px solid var(--border-subtle);
  }
  .feature-info { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .feature-name { font-weight: 600; font-size: 12.5px; color: var(--fg); }
  .feature-desc { font-size: 11.5px; color: var(--fg-muted); line-height: 1.35; }
  .switch {
    position: relative;
    width: 38px;
    height: 22px;
    padding: 0;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--bg-subtle);
    cursor: pointer;
    flex-shrink: 0;
    transition: background 0.15s ease, border-color 0.15s ease;
  }
  .switch[aria-checked="true"] {
    background: var(--accent);
    border-color: var(--accent);
  }
  .switch:disabled { opacity: 0.5; cursor: not-allowed; }
  .switch-knob {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #ffffff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    transition: transform 0.15s ease;
  }
  .switch[aria-checked="true"] .switch-knob {
    transform: translateX(16px);
  }
  .models-details summary {
    cursor: pointer;
    font-size: 12px;
    font-weight: 600;
    color: var(--fg-muted);
    user-select: none;
  }
  .models-details .chips { margin-top: 8px; }
  select {
    appearance: none;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
    border-radius: 8px;
    padding: 6px 26px 6px 10px;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    background-image: linear-gradient(45deg, transparent 50%, var(--fg-muted) 50%), linear-gradient(135deg, var(--fg-muted) 50%, transparent 50%);
    background-position: calc(100% - 14px) 50%, calc(100% - 9px) 50%;
    background-size: 5px 5px, 5px 5px;
    background-repeat: no-repeat;
  }
  select:hover:not(:disabled) { border-color: var(--accent); }
  select:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
  select:disabled { opacity: 0.55; cursor: not-allowed; }
  .terms-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding: 7px 10px;
    border-radius: 9px;
    background: var(--bg);
    border: 1px solid var(--border-subtle);
  }
  .terms-meta {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 12px;
    color: var(--fg-muted);
  }
  .history-notice {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 9px 11px;
    border-radius: 9px;
    background: var(--warn-bg);
    color: var(--warn-fg);
    font-size: 12px;
    line-height: 1.4;
  }
  .history-note { opacity: 0.92; }
  .history-confirm {
    padding: 8px 11px;
    border-radius: 9px;
    background: var(--err-bg);
    color: var(--err-fg);
    font-size: 12px;
    line-height: 1.4;
  }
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
  const AVATAR_DATA_URI = 'data:image/png;base64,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';
  const RPC_TIMEOUT_MS = 15000;
  const TERMS_RPC_TIMEOUT_MS = 35000;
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
    privacyCheckIncomplete: false,
    pendingLogin: null,
    features: null,
    acceptTerms: false,
    confirmTermsSnapshot: null,
    confirmHistorySnapshot: null,
    callbackInput: '',
    manualCopyFlowId: null,
    copiedFlowId: null,
    confirmLogoutSnapshot: null,
    banner: null,
    openDetails: {
      pendingCallback: false,
      pendingCallbackFlowId: null,
      models: false,
      terms: false,
    },
  };

  let autoPrivacyCheckedKey = null;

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
    if (state.connectionMode === 'gateway' || !state.signedIn || epochChanged) {
      autoPrivacyCheckedKey = null;
      state.confirmHistorySnapshot = null;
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
      state.confirmLogoutSnapshot = null;
      if (state.connectionMode !== 'gateway') {
        state.openDetails.models = false;
      }
      state.openDetails.terms = false;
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
    const res = await callTool('gemini_account_ui_action', {
      action: 'complete_callback',
      ...(flowId ? { flow_id: flowId } : {}),
      callback_url: val,
    });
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
    state.confirmLogoutSnapshot = null;
    state.confirmTermsSnapshot = null;
    state.confirmHistorySnapshot = null;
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
    const res = await callTool('gemini_account_ui_action', { action: 'clear_gateway_config' });
    if (res && !res.isError) {
      state.gatewayUrlInput = '';
      state.gatewayApiKeyInput = '';
      state.gatewayClearApiKey = false;
      state.gatewayDirty = false;
      render();
    }
  }

  function renderConnectionModeBar(disabled) {
    return el('div', { class: 'mode-bar', 'data-role': 'connection-mode-bar' },
      el('span', { class: 'section-title' }, t('connectionModeLabel')),
      el('div', { class: 'mode-switch', role: 'group', 'aria-label': t('connectionModeLabel'), 'data-role': 'connection-mode-switch' },
        el('button', {
          type: 'button',
          class: 'mode-btn',
          'data-role': 'mode-btn',
          'data-mode': 'direct',
          'aria-pressed': state.connectionMode === 'direct' ? 'true' : 'false',
          disabled: Boolean(disabled),
          onclick: () => onSetConnectionMode('direct'),
        }, t('modeDirectOAuth')),
        el('button', {
          type: 'button',
          class: 'mode-btn',
          'data-role': 'mode-btn',
          'data-mode': 'gateway',
          'aria-pressed': state.connectionMode === 'gateway' ? 'true' : 'false',
          disabled: Boolean(disabled),
          onclick: () => onSetConnectionMode('gateway'),
        }, t('modeGateway')),
      ),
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
        disabled: state.busy || Boolean(features.corrupt) || (isGateway && !gw.configured),
        onchange: (e) => onSetDefaultModel(e.target.value),
      },
      ...optionSpecs.map((opt) =>
        el('option', { value: opt.value, selected: opt.value === savedDefault }, opt.label),
      ),
    );
    selectEl.value = savedDefault;

    return el('div', { class: 'card' },
      el('div', { class: 'section-head' },
        el('span', { class: 'section-title' }, t('workerSection')),
        el('span', { class: 'subtitle' }, 'gemini-app-worker'),
      ),
      el('div', { class: 'feature-row' },
        el('div', { class: 'feature-info' },
          el('div', { class: 'feature-name' }, t('workerDefaultModel')),
          el('div', { class: 'feature-desc' }, t('workerDefaultModelDesc')),
        ),
        selectEl,
      ),
      !isGateway && savedUnavailable && autoResolved
        ? el('div', { class: 'subtitle' }, t('workerModelFallbackNote', {
            saved: savedDefault,
            tier: (state.tierConfirmed && state.tierLabel) ? state.tierLabel : t('thisPlan'),
            fallback: autoResolved,
          }))
        : null,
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
        placeholder: 'http://localhost:.../callback?state=...&code=...',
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

      root.appendChild(
        el('div', { class: 'card' },
          el('div', { class: 'section-head' },
            el('span', { class: 'section-title' }, t('accountSection')),
            state.readOnlyExternal ? el('span', { class: 'subtitle' }, t('externalAuthBadge')) : null,
          ),
          identityRow,
          termsRow,
          historyRow,
          accountActions,
        ),
      );

      const featuresCard = renderFeaturesCard();
      if (featuresCard) root.appendChild(featuresCard);
      const workerCard = renderWorkerCard();
      if (workerCard) root.appendChild(workerCard);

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
