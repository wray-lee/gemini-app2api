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
  callbackUrlAriaLabel: Object.freeze({
    en: 'Localhost OAuth redirect URL',
    'zh-HK': 'localhost OAuth 回呼網址',
    'zh-CN': 'localhost OAuth 回调 URL',
  }),
  callbackUrlRequired: Object.freeze({
    en: 'Paste the full localhost redirect URL first.',
    'zh-HK': '請先貼上完整的 localhost 回呼網址。',
    'zh-CN': '请先粘贴完整的 localhost 回调 URL。',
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
    en: 'Use Gemini App native Veo to generate 16:9 / 9:16 MP4 videos with audio or animated GIFs (non-temporary chat with automatic best-effort cleanup).',
    'zh-HK': '使用 Gemini App 原生 Veo 生成 16:9 / 9:16 含音訊 MP4 影片或動態 GIF（非暫時對話，完成後自動嘗試清理）。',
    'zh-CN': '使用 Gemini App 原生 Veo 生成 16:9 / 9:16 带音频 MP4 视频或动态 GIF（非临时对话，完成后自动尝试清理）。',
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
  workerDisabledDesc: Object.freeze({
    en: 'Worker subagent (ask_gemini) is disabled. Turn it ON above to re-enable.',
    'zh-HK': 'Worker 子代理（ask_gemini）已停用。於上方開啟開關即可重新啟用。',
    'zh-CN': 'Worker 子代理（ask_gemini）已禁用。在上方开启开关即可重新启用。',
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
  quotaResetsWithCountdown: Object.freeze({
    en: 'resets {countdown} ({local})',
    'zh-HK': '{countdown}重置（{local}）',
    'zh-CN': '{countdown}重置（{local}）',
  }),
  quotaResetPassedAt: Object.freeze({
    en: 'reset time passed ({local})',
    'zh-HK': '重置時間已過（{local}）',
    'zh-CN': '重置时间已过（{local}）',
  }),
  quotaResetSoonAt: Object.freeze({
    en: 'resetting soon ({local})',
    'zh-HK': '即將重置（{local}）',
    'zh-CN': '即将重置（{local}）',
  }),
  quotaInDaysHours: Object.freeze({
    en: 'in {d}d {h}h',
    'zh-HK': '{d} 天 {h} 小時後',
    'zh-CN': '{d} 天 {h} 小时后',
  }),
  quotaInDays: Object.freeze({
    en: 'in {d}d',
    'zh-HK': '{d} 天後',
    'zh-CN': '{d} 天后',
  }),
  quotaInHoursMins: Object.freeze({
    en: 'in {h}h {m}m',
    'zh-HK': '{h} 小時 {m} 分鐘後',
    'zh-CN': '{h} 小时 {m} 分钟后',
  }),
  quotaInHours: Object.freeze({
    en: 'in {h}h',
    'zh-HK': '{h} 小時後',
    'zh-CN': '{h} 小时后',
  }),
  quotaInMins: Object.freeze({
    en: 'in {m}m',
    'zh-HK': '{m} 分鐘後',
    'zh-CN': '{m} 分钟后',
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
  modeSwitchToGateway: Object.freeze({
    en: 'Switch to Gateway',
    'zh-HK': '切換至 Gateway',
    'zh-CN': '切换至 Gateway',
  }),
  modeSwitchToDirect: Object.freeze({
    en: 'Switch to Direct OAuth',
    'zh-HK': '切換至直連 OAuth',
    'zh-CN': '切换至直连 OAuth',
  }),
  modeSwitchLockedByRouting: Object.freeze({
    en: 'Disable & Restore Antigravity Model Routing below before switching mode.',
    'zh-HK': '請先於下方停用並還原 Antigravity 全局模型路由，再切換連線模式。',
    'zh-CN': '请先在下方停用并恢复 Antigravity 全局模型路由，再切换连接模式。',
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
  gatewayApiKeyShow: Object.freeze({
    en: 'Show',
    'zh-HK': '顯示',
    'zh-CN': '显示',
  }),
  gatewayApiKeyHide: Object.freeze({
    en: 'Hide',
    'zh-HK': '隱藏',
    'zh-CN': '隐藏',
  }),
  gatewayUnsavedChanges: Object.freeze({
    en: 'Unsaved changes',
    'zh-HK': '有未儲存變更',
    'zh-CN': '有未保存更改',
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
  gatewayClearConfirmBtn: Object.freeze({
    en: 'Confirm Clear',
    'zh-HK': '確認清除',
    'zh-CN': '确认清除',
  }),
  gatewayClearConfirmDesc: Object.freeze({
    en: 'Remove the saved Gateway URL and API key from this plugin?',
    'zh-HK': '要從此插件移除已儲存的 Gateway 網址與 API 金鑰嗎？',
    'zh-CN': '要从此插件移除已保存的 Gateway 地址与 API 密钥吗？',
  }),
  tierFree: Object.freeze({
    en: 'Free',
    'zh-HK': '免費版',
    'zh-CN': '免费版',
  }),
  tierUnknown: Object.freeze({
    en: 'Unknown',
    'zh-HK': '未知方案',
    'zh-CN': '未知方案',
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
  historyGatewayBody: Object.freeze({
    en: 'Explicit models (Neon, Helium, Carbon), Veo video, and YouTube require Gemini History on and run as ordinary Gemini chats on the pool accounts (Veo and YouTube run best-effort cleanup); Auto, Search, Image, and Music use temporary chat. Gateway mode keeps credentials on the Gateway, so this panel never queries a Google account — check account status in the Gateway Admin Panel → Accounts.',
    'zh-HK': '明確指定模型（Neon、Helium、Carbon）、Veo 影片與 YouTube 需帳號池開啟 Gemini 記錄並以普通對話執行（Veo 與 YouTube 會自動嘗試清理）；Auto、搜尋、圖片與音樂使用暫時對話。Gateway 模式憑證留在 Gateway 端，此面板不會查詢 Google 帳號，請在 Gateway Admin Panel → Accounts 查看狀態。',
    'zh-CN': '明确指定模型（Neon、Helium、Carbon）、Veo 视频与 YouTube 需账号池开启 Gemini 历史记录并以普通对话运行（Veo 与 YouTube 会自动尝试清理）；Auto、搜索、图片与音乐使用临时对话。Gateway 模式凭据留在 Gateway 端，此面板不会查询 Google 账号，请在 Gateway Admin Panel → Accounts 查看状态。',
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
    en: 'Turns on Gemini History for this Google account so explicit models (Neon, Helium, Carbon) and YouTube summary work. Prompts and tool results may be saved in Gemini Activity (manage Model Training separately on Google Gemini Activity).',
    'zh-HK': '為此 Google 帳號開啟 Gemini 記錄，使明確指定模型（Neon、Helium、Carbon）與 YouTube 摘要可正常運作。提示詞與工具結果可能會保存於 Gemini 活動記錄（模型訓練請另外前往 Google Gemini 活動關閉）。',
    'zh-CN': '为此 Google 账号开启 Gemini 历史记录，使明确指定模型（Neon、Helium、Carbon）与 YouTube 摘要正常运行。提示词与工具结果可能保存在 Gemini 活动记录中（模型训练请另外前往 Google Gemini 活动关闭）。',
  }),
  historyConfirmOffDesc: Object.freeze({
    en: 'Turns off Gemini History for this Google account. Google will force Auto model selection, so explicit models (Neon, Helium, Carbon) and YouTube summary will fail until turned back on.',
    'zh-HK': '為此 Google 帳號關閉 Gemini 記錄。關閉後 Google 會強制使用 Auto 模型，明確指定模型（Neon、Helium、Carbon）與 YouTube 摘要將失敗，直到重新開啟。',
    'zh-CN': '为此 Google 账号关闭 Gemini 历史记录。关闭后 Google 会强制使用 Auto 模型，明确指定模型（Neon、Helium、Carbon）与 YouTube 摘要将失败，直到重新开启。',
  }),
  watermarkRowLabel: Object.freeze({
    en: 'Media Watermark',
    'zh-HK': '媒體浮水印',
    'zh-CN': '媒体水印',
  }),
  watermarkLabelOn: Object.freeze({
    en: 'On',
    'zh-HK': '已開啟',
    'zh-CN': '已开启',
  }),
  watermarkLabelOff: Object.freeze({
    en: 'Off',
    'zh-HK': '已關閉',
    'zh-CN': '已关闭',
  }),
  watermarkLabelUnset: Object.freeze({
    en: 'Default (unset)',
    'zh-HK': '預設（未設定）',
    'zh-CN': '默认（未设置）',
  }),
  watermarkTurnOffBtn: Object.freeze({
    en: 'Turn off',
    'zh-HK': '關閉',
    'zh-CN': '关闭',
  }),
  watermarkLockOffBtn: Object.freeze({
    en: 'Lock off',
    'zh-HK': '鎖定關閉',
    'zh-CN': '锁定关闭',
  }),
  watermarkTurnOnBtn: Object.freeze({
    en: 'Turn on',
    'zh-HK': '開啟',
    'zh-CN': '开启',
  }),
  watermarkConfirmLockOff: Object.freeze({
    en: 'Confirm lock off',
    'zh-HK': '確認鎖定關閉',
    'zh-CN': '确认锁定关闭',
  }),
  watermarkConfirmOffDesc: Object.freeze({
    en: 'Sets Settings → Media Watermark = Off (enable_visible_watermark = false) and verifies by reading back. Removes only the visible corner logo; invisible SynthID / C2PA watermarks remain unchanged.',
    'zh-HK': '將設定「媒體浮水印 = 關閉」（enable_visible_watermark = false）並讀回驗證，僅移除可見角落標誌，隱形 SynthID／C2PA 浮水印不受影響。',
    'zh-CN': '将设置「媒体水印 = 关闭」（enable_visible_watermark = false）并读回验证，仅移除可见角落标志，隐形 SynthID／C2PA 水印不受影响。',
  }),
  watermarkConfirmOnDesc: Object.freeze({
    en: 'Enables the visible corner logo (Settings → Media Watermark / enable_visible_watermark = true) on generated images, videos, and music and verifies by reading back.',
    'zh-HK': '為生成圖片、影片與音樂開啟可見角落標誌（設定 → 媒體浮水印／enable_visible_watermark = true）並讀回驗證。',
    'zh-CN': '为生成图片、视频与音乐开启可见角落标志（设置 → 媒体水印／enable_visible_watermark = true）并读回验证。',
  }),
  privacyRecheckBtn: Object.freeze({
    en: 'Re-check',
    'zh-HK': '重新檢查',
    'zh-CN': '重新检查',
  }),
  memoryLabelOn: Object.freeze({
    en: 'ON',
    'zh-HK': '已開啟',
    'zh-CN': '已开启',
  }),
  privacyIncompletePill: Object.freeze({
    en: 'Unchecked',
    'zh-HK': '未完成',
    'zh-CN': '未完成',
  }),
  memoryOnTitle: Object.freeze({
    en: 'Gemini Memory is ON (strongly recommended to turn off)',
    'zh-HK': 'Gemini 記憶已開啟（強烈建議關閉）',
    'zh-CN': 'Gemini 记忆已开启（强烈建议关闭）',
  }),
  memoryOnWarning: Object.freeze({
    en: 'Gemini Memory (Settings → Personal Intelligence → Memory) learns from chats on this Google account and can contaminate all other conversations. Turn it off for API/coding use — existing chats are not deleted and explicit models continue working.',
    'zh-HK': 'Gemini 記憶（設定 → 個人化智能 → 記憶）會從此 Google 帳號上的對話學習並污染其他所有對話。強烈建議在 API 與程式用途關閉；關閉不會刪除現有對話，明確模型亦可繼續正常運作。',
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
    'zh-HK': '部分 Google 帳號私隱狀態檢查未完成。請重新檢查，以確認 Gemini 記錄已開啟且記憶已關閉。',
    'zh-CN': '部分 Google 账号隐私状态检查未完成。请重新检查，以确认 Gemini 历史记录已开启且记忆已关闭。',
  }),
  agyRoutingSection: Object.freeze({
    en: 'Antigravity Model Routing',
    'zh-HK': 'Antigravity 全局模型路由',
    'zh-CN': 'Antigravity 全局模型路由',
  }),
  agyRoutingIntro: Object.freeze({
    en: 'Route all Antigravity conversations through this Gateway via ~/.gemini/config/config.json.',
    'zh-HK': '透過 ~/.gemini/config/config.json 讓所有 Antigravity 對話使用此 Gateway。',
    'zh-CN': '通过 ~/.gemini/config/config.json 让所有 Antigravity 对话使用此 Gateway。',
  }),
  agyRoutingPillDisabled: Object.freeze({
    en: 'Disabled',
    'zh-HK': '未啟用',
    'zh-CN': '未启用',
  }),
  agyRoutingPillConfigured: Object.freeze({
    en: 'Configured · Restart to apply',
    'zh-HK': '已設定 · 需重啟生效',
    'zh-CN': '已配置 · 需重启生效',
  }),
  agyRoutingPillEnabled: Object.freeze({
    en: 'Enabled',
    'zh-HK': '已啟用',
    'zh-CN': '已启用',
  }),
  agyRoutingPillModified: Object.freeze({
    en: 'Modified externally',
    'zh-HK': '已被外部修改',
    'zh-CN': '已被外部修改',
  }),
  agyRoutingPillConflict: Object.freeze({
    en: 'External gateway active',
    'zh-HK': '已有外部 Gateway',
    'zh-CN': '已有外部 Gateway',
  }),
  agyRoutingPillCorrupt: Object.freeze({
    en: 'Config unreadable',
    'zh-HK': '設定檔異常',
    'zh-CN': '配置异常',
  }),
  agyRoutingPillOwnershipIssue: Object.freeze({
    en: 'Backup state issue',
    'zh-HK': '備份狀態異常',
    'zh-CN': '备份状态异常',
  }),
  agyRoutingOverrideAdmin: Object.freeze({
    en: 'Enterprise admin_settings.json policy is present and takes precedence over user ~/.gemini/config/config.json.',
    'zh-HK': '偵測到企業級 admin_settings.json 政策，其優先級高於使用者 ~/.gemini/config/config.json。',
    'zh-CN': '检测到企业级 admin_settings.json 策略，其优先级高于用户 ~/.gemini/config/config.json。',
  }),
  agyRoutingOverrideAdminUnreadable: Object.freeze({
    en: 'An admin_settings.json policy file exists but could not be read; it may override ~/.gemini/config/config.json.',
    'zh-HK': '偵測到無法讀取的 admin_settings.json 政策檔，它可能會覆寫 ~/.gemini/config/config.json。',
    'zh-CN': '检测到无法读取的 admin_settings.json 策略文件，它可能会覆盖 ~/.gemini/config/config.json。',
  }),
  agyRoutingOverrideEnv: Object.freeze({
    en: 'Environment override detected ({vars}); it takes precedence over ~/.gemini/config/config.json.',
    'zh-HK': '偵測到環境變數覆寫（{vars}），其優先級高於 ~/.gemini/config/config.json。',
    'zh-CN': '检测到环境变量覆盖（{vars}），其优先级高于 ~/.gemini/config/config.json。',
  }),
  agyRoutingConflictBanner: Object.freeze({
    en: '~/.gemini/config/config.json already has an unmanaged gateway enabled. Refusing to overwrite it automatically.',
    'zh-HK': '~/.gemini/config/config.json 已啟用非本插件管理的 Gateway，系統已拒絕自動覆寫以防損壞原有設定。',
    'zh-CN': '~/.gemini/config/config.json 已启用非本插件管理的 Gateway，系统已拒绝自动覆盖以防损坏原有配置。',
  }),
  agyRoutingDriftBanner: Object.freeze({
    en: 'Gateway/models fields in ~/.gemini/config/config.json were modified externally. Automatic restore is paused to protect your edits; use Force Restore if you want to reset them.',
    'zh-HK': '~/.gemini/config/config.json 中的 gateway／models 欄位已被外部修改。自動還原已暫停以保留您的編輯；如需強制還原請按「強制還原」。',
    'zh-CN': '~/.gemini/config/config.json 中的 gateway／models 字段已被外部修改。自动恢复已暂停以保护你的编辑；如需强制恢复请点击“强制恢复”。',
  }),
  agyRoutingOwnershipMismatchBanner: Object.freeze({
    en: 'Saved routing backup points to a different config.json path. Automatic write and restore are disabled to protect both configs; inspect ~/.gemini/config/config.json manually.',
    'zh-HK': '已儲存的路由備份指向另一個 config.json 路徑。為保護兩邊設定，已停用自動寫入與還原；請手動檢查 ~/.gemini/config/config.json。',
    'zh-CN': '已保存的路由备份指向另一个 config.json 路径。为保护两边配置，已禁用自动写入与恢复；请手动检查 ~/.gemini/config/config.json。',
  }),
  agyRoutingOwnershipCorruptBanner: Object.freeze({
    en: 'Saved routing backup state file is unreadable or corrupt. Automatic write and restore are disabled to protect ~/.gemini/config/config.json; inspect it manually.',
    'zh-HK': '已儲存的路由備份狀態檔無法讀取或已損毀。為保護 ~/.gemini/config/config.json，已停用自動寫入與還原；請手動檢查。',
    'zh-CN': '已保存的路由备份状态文件无法读取或已损坏。为保护 ~/.gemini/config/config.json，已禁用自动写入与恢复；请手动检查。',
  }),
  agyRoutingModelsLabel: Object.freeze({
    en: 'Routed models ({count})',
    'zh-HK': '已路由模型（{count}）',
    'zh-CN': '已路由模型（{count}）',
  }),
  agyRoutingRestartHint: Object.freeze({
    en: 'Restart Antigravity for ~/.gemini/config/config.json changes to take effect.',
    'zh-HK': '修改 ~/.gemini/config/config.json 後，請重新啟動 Antigravity 以套用變更。',
    'zh-CN': '修改 ~/.gemini/config/config.json 后，请重启 Antigravity 以使更改生效。',
  }),
  agyRoutingNeedGatewayHint: Object.freeze({
    en: 'Save your Gateway URL and API key above first.',
    'zh-HK': '請先於上方儲存 Gateway 網址與 API 金鑰。',
    'zh-CN': '请先在上方保存 Gateway 地址与 API 密钥。',
  }),
  agyRoutingHttpsRequiredHint: Object.freeze({
    en: 'Antigravity requires HTTPS for remote/LAN Gateways (plain HTTP is allowed only on localhost / 127.0.0.1 / ::1).',
    'zh-HK': 'Antigravity 要求遠端或區網 Gateway 必須使用 HTTPS（僅 localhost / 127.0.0.1 / ::1 允許純 HTTP）。',
    'zh-CN': 'Antigravity 要求远程或局域网 Gateway 必须使用 HTTPS（仅 localhost / 127.0.0.1 / ::1 允许明文 HTTP）。',
  }),
  agyRoutingNeedApiKeyHint: Object.freeze({
    en: 'Save a Gateway API key above first (a dedicated revocable key is recommended).',
    'zh-HK': '請先於上方儲存 Gateway API 金鑰（建議建立專用且可隨時撤銷的金鑰）。',
    'zh-CN': '请先在上方保存 Gateway API 密钥（建议创建专用且可随时撤销的密钥）。',
  }),
  agyRoutingEnableBtn: Object.freeze({
    en: 'Enable for Antigravity',
    'zh-HK': '一鍵套用至 Antigravity',
    'zh-CN': '一键应用至 Antigravity',
  }),
  agyRoutingSyncBtn: Object.freeze({
    en: 'Sync Models & Config',
    'zh-HK': '同步模型與設定',
    'zh-CN': '同步模型与配置',
  }),
  agyRoutingDisableBtn: Object.freeze({
    en: 'Disable & Restore',
    'zh-HK': '停用並還原設定',
    'zh-CN': '停用并恢复配置',
  }),
  agyRoutingForceDisableBtn: Object.freeze({
    en: 'Force Restore',
    'zh-HK': '強制還原',
    'zh-CN': '强制恢复',
  }),
  agyRoutingConfirmEnableBtn: Object.freeze({
    en: 'Confirm & Write config.json',
    'zh-HK': '確認寫入 config.json',
    'zh-CN': '确认写入 config.json',
  }),
  agyRoutingConfirmForceDesc: Object.freeze({
    en: 'Force Restore will discard external edits to the gateway and models fields in ~/.gemini/config/config.json and restore the original backup.',
    'zh-HK': '強制還原將會覆蓋您對 ~/.gemini/config/config.json 中 gateway 與 models 欄位的外部修改，並還原至原本備份。',
    'zh-CN': '强制恢复将会覆盖你对 ~/.gemini/config/config.json 中 gateway 与 models 字段的外部修改，并恢复至原有备份。',
  }),
  agyRoutingConfirmForceBtn: Object.freeze({
    en: 'Confirm Force Restore',
    'zh-HK': '確認強制還原',
    'zh-CN': '确认强制恢复',
  }),
  agyRoutingCliTip: Object.freeze({
    en: 'Emergency CLI restore (works offline)',
    'zh-HK': '離線 CLI 緊急還原',
    'zh-CN': '离线 CLI 紧急恢复',
  }),
  agyRoutingDirectSignInFirst: Object.freeze({
    en: 'Sign in with your Google account above first to use Direct OAuth with Antigravity.',
    'zh-HK': '請先於上方登入 Google 帳號，即可於直連 OAuth 模式下套用至 Antigravity。',
    'zh-CN': '请先在上方登录 Google 账号，即可在直连 OAuth 模式下应用至 Antigravity。',
  }),
  agyRoutingBridgeRunning: Object.freeze({
    en: 'Local Bridge running',
    'zh-HK': '本機橋接運行中',
    'zh-CN': '本地桥接运行中',
  }),
  agyRoutingBridgeStopped: Object.freeze({
    en: 'Start local bridge to enable without Gateway',
    'zh-HK': '啟動輕量本機橋接即可免安裝 Gateway 套用',
    'zh-CN': '启动轻量本地桥接即可免安装 Gateway 应用',
  }),
  agyRoutingBridgePortConflict: Object.freeze({
    en: 'Another local service is using the bridge port. Stop it or run the bridge with a different --port.',
    'zh-HK': '本機橋接連接埠正被其他服務佔用，請釋放該連接埠或以 --port 指定其他連接埠啟動。',
    'zh-CN': '本地桥接端口正被其他服务占用，请释放该端口或使用 --port 指定其他端口启动。',
  }),
  agyRoutingBridgeCheckBtn: Object.freeze({
    en: 'Check Bridge',
    'zh-HK': '檢查連線',
    'zh-CN': '检查连接',
  }),
  agyRoutingConfirmDirectItem1: Object.freeze({
    en: 'Routes ALL Antigravity chats through your local Direct Bridge using this Google sign-in (replaces built-in Google account quota).',
    'zh-HK': '將所有 Antigravity 對話經本機輕量橋接路由至此 Google 登入帳號（會取代內建 Google 帳號額度）。',
    'zh-CN': '将所有 Antigravity 对话经本地轻量桥接路由至此 Google 登录账号（会替代内置 Google 账号额度）。',
  }),
  agyRoutingConfirmDirectItem3: Object.freeze({
    en: 'Writes a dedicated local loopback key to ~/.gemini/config/config.json (0600) — your Google OAuth token is never written there. Click Disable & Restore before disabling or uninstalling this plugin.',
    'zh-HK': '僅將本機專用金鑰寫入 ~/.gemini/config/config.json（0600），不會寫入您的 Google OAuth 憑證。停用或移除本插件前，請先點擊「停用並還原設定」。',
    'zh-CN': '仅将本地专用密钥写入 ~/.gemini/config/config.json（0600），不会写入你的 Google OAuth 凭据。停用或卸载本插件前，请先点击“停用并恢复配置”。',
  }),
  agyRoutingBridgeKeepRunningNote: Object.freeze({
    en: 'Keep npx -y mcp-gemini-app proxy running while using Antigravity with Direct OAuth routing.',
    'zh-HK': '使用直連 OAuth 全局模型路由期間，請保持 npx -y mcp-gemini-app proxy 運行。',
    'zh-CN': '使用直连 OAuth 全局模型路由期间，请保持 npx -y mcp-gemini-app proxy 运行。',
  }),
  agyRoutingBridgeAutoManagedNote: Object.freeze({
    en: 'Built-in local bridge starts automatically with Antigravity. Click Disable & Restore before disabling or removing this plugin.',
    'zh-HK': '內建本機橋接會隨 Antigravity 自動啟停；停用或移除本插件前請先按「停用並還原設定」。',
    'zh-CN': '内置本地桥接会随 Antigravity 自动启停；停用或卸载本插件前请先点击“停用并恢复配置”。',
  }),
  agyRoutingDirectIntro: Object.freeze({
    en: 'Route all Antigravity conversations through this Google account via ~/.gemini/config/config.json (built-in local bridge, no separate Gateway needed).',
    'zh-HK': '透過 ~/.gemini/config/config.json 與內建輕量本機橋接，讓所有 Antigravity 對話直接使用此 Google 帳號（免安裝 Gateway）。',
    'zh-CN': '通过 ~/.gemini/config/config.json 与内置轻量本地桥接，让所有 Antigravity 对话直接使用此 Google 账号（免安装 Gateway）。',
  }),
  agyRoutingDirectBridgeIntro: Object.freeze({
    en: 'Route all Antigravity conversations through this Google account via ~/.gemini/config/config.json and the local Direct Bridge (no separate Gateway needed).',
    'zh-HK': '透過 ~/.gemini/config/config.json 與本機輕量橋接，讓所有 Antigravity 對話直接使用此 Google 帳號（免安裝 Gateway）。',
    'zh-CN': '通过 ~/.gemini/config/config.json 与本地轻量桥接，让所有 Antigravity 对话直接使用此 Google 账号（免安装 Gateway）。',
  }),
  agyRoutingBridgeCmdAria: Object.freeze({
    en: 'Direct Bridge start command',
    'zh-HK': '本機橋接啟動指令',
    'zh-CN': '本地桥接启动命令',
  }),
  agyRoutingCliCmdAria: Object.freeze({
    en: 'Emergency CLI restore command',
    'zh-HK': '離線 CLI 緊急還原指令',
    'zh-CN': '离线 CLI 紧急恢复命令',
  }),
  agyRoutingCopyCmdBlocked: Object.freeze({
    en: 'Clipboard access is blocked here. Select and copy the command below.',
    'zh-HK': '目前環境已封鎖剪貼簿存取，請直接選取並複製下方的指令。',
    'zh-CN': '当前环境已限制剪贴板访问，请直接选中并复制下方命令。',
  }),
  agyRoutingManualCopyAria: Object.freeze({
    en: 'Command to copy manually',
    'zh-HK': '手動複製指令',
    'zh-CN': '手动复制命令',
  }),
  agyRoutingRestartBadge: Object.freeze({
    en: 'Restart required',
    'zh-HK': '需要重新啟動',
    'zh-CN': '需要重启',
  }),
  agyRoutingRestartEnabledTitle: Object.freeze({
    en: 'Routing saved — Restart Antigravity now',
    'zh-HK': '已寫入路由設定 — 請立即重新啟動 Antigravity',
    'zh-CN': '已写入路由配置 — 请立即重启 Antigravity',
  }),
  agyRoutingRestartSyncedTitle: Object.freeze({
    en: 'Models synced — Restart Antigravity to reload',
    'zh-HK': '已同步模型設定 — 請重新啟動 Antigravity 以載入',
    'zh-CN': '已同步模型配置 — 请重启 Antigravity 以加载',
  }),
  agyRoutingRestartDisabledTitle: Object.freeze({
    en: 'Config restored — Restart Antigravity to switch back',
    'zh-HK': '已還原原始設定 — 請重新啟動 Antigravity 以切回內建模型',
    'zh-CN': '已恢复原始配置 — 请重启 Antigravity 以切回内置模型',
  }),
  agyRoutingRestartActionDesc: Object.freeze({
    en: 'Antigravity only reads ~/.gemini/config/config.json on startup. Fully quit and reopen Antigravity so your changes take effect.',
    'zh-HK': 'Antigravity 僅於啟動時讀取 ~/.gemini/config/config.json。請完整結束並重新開啟 Antigravity，變更才會生效。',
    'zh-CN': 'Antigravity 仅在启动时读取 ~/.gemini/config/config.json。请完整退出并重新打开 Antigravity，更改才会生效。',
  }),
  agyRoutingRestartManualNote: Object.freeze({
    en: 'Plugins cannot auto-restart Antigravity — quit completely, then reopen.',
    'zh-HK': '插件無法自動重啟 Antigravity，請手動完整結束後再重新開啟。',
    'zh-CN': '插件无法自动重启 Antigravity，请手动完整退出后再重新打开。',
  }),
  agyRoutingRestartDismiss: Object.freeze({
    en: 'Later',
    'zh-HK': '稍後再重啟',
    'zh-CN': '稍后再重启',
  }),
  agyRoutingRestartCardTitle: Object.freeze({
    en: 'Restart Antigravity to apply changes',
    'zh-HK': '請重新啟動 Antigravity 以套用變更',
    'zh-CN': '请重启 Antigravity 以应用更改',
  }),
  agyRoutingConfirmTitle: Object.freeze({
    en: 'Review before enabling global routing',
    'zh-HK': '啟用全局模型路由前請確認',
    'zh-CN': '启用全局模型路由前请确认',
  }),
  agyRoutingConfirmItem1: Object.freeze({
    en: 'Routes ALL Antigravity chats through this Gateway (replaces built-in Google account quota).',
    'zh-HK': '將所有 Antigravity 對話路由至此 Gateway（會取代內建 Google 帳號額度）。',
    'zh-CN': '将所有 Antigravity 对话路由至此 Gateway（会替代内置 Google 账号额度）。',
  }),
  agyRoutingConfirmItem2: Object.freeze({
    en: 'Built-in Voice, Remote Agents/Web, and ACP IDEs are unavailable while enabled.',
    'zh-HK': '啟用期間內建 Voice、Remote Agents/Web 與 ACP IDE 無法使用。',
    'zh-CN': '启用期间内置 Voice、Remote Agents/Web 与 ACP IDE 无法使用。',
  }),
  agyRoutingConfirmItem3: Object.freeze({
    en: 'Writes your Gateway API key to ~/.gemini/config/config.json (0600); a dedicated revocable key is recommended.',
    'zh-HK': '會將 Gateway API 金鑰寫入 ~/.gemini/config/config.json（0600）；建議使用專用可撤銷金鑰。',
    'zh-CN': '会将 Gateway API 密钥写入 ~/.gemini/config/config.json（0600）；建议使用专用可撤销密钥。',
  }),
  agyRoutingConfirmItem4: Object.freeze({
    en: 'Requires a full Antigravity restart afterward for changes to take effect.',
    'zh-HK': '完成寫入後必須完整重新啟動 Antigravity 才會生效。',
    'zh-CN': '完成写入后必须完整重启 Antigravity 才会生效。',
  }),
  agyRoutingCopyCmd: Object.freeze({
    en: 'Copy',
    'zh-HK': '複製',
    'zh-CN': '复制',
  }),
  agyRoutingCopiedCmd: Object.freeze({
    en: 'Copied',
    'zh-HK': '已複製',
    'zh-CN': '已复制',
  }),
  agyRoutingKbdMac: Object.freeze({
    en: 'macOS Quit',
    'zh-HK': 'macOS 結束',
    'zh-CN': 'macOS 退出',
  }),
  agyRoutingKbdWin: Object.freeze({
    en: 'Win / Linux Quit',
    'zh-HK': 'Win / Linux 結束',
    'zh-CN': 'Win / Linux 退出',
  }),
  clearConversationsSummary: Object.freeze({
    en: 'Clear ALL Gemini Conversations',
    'zh-HK': '清除所有 Gemini 對話',
    'zh-CN': '清除所有 Gemini 对话',
  }),
  clearConversationsDesc: Object.freeze({
    en: 'Check or permanently delete all Gemini conversations saved on this Google account across web, mobile, and API.',
    'zh-HK': '查看或永久刪除此 Google 帳號在網頁、手機及 API 上的所有 Gemini 對話。',
    'zh-CN': '查看或永久删除此 Google 账号在网页、手机及 API 上的所有 Gemini 对话。',
  }),
  checkConversationsCountBtn: Object.freeze({
    en: 'Check Count',
    'zh-HK': '檢查數量',
    'zh-CN': '检查数量',
  }),
  conversationsCountText: Object.freeze({
    en: 'Saved conversations: {count}',
    'zh-HK': '已儲存對話數：{count}',
    'zh-CN': '已保存对话数：{count}',
  }),
  conversationsCountTruncated: Object.freeze({
    en: 'Saved conversations: {count}+ (truncated)',
    'zh-HK': '已儲存對話數：{count}+（已截斷）',
    'zh-CN': '已保存对话数：{count}+（已截断）',
  }),
  conversationsLastClearText: Object.freeze({
    en: 'Last clear: deleted {deleted}, failed {failed}, remaining {remaining}',
    'zh-HK': '上次清除：已刪除 {deleted}、失敗 {failed}、剩餘 {remaining}',
    'zh-CN': '上次清除：已删除 {deleted}、失败 {failed}、剩余 {remaining}',
  }),
  clearConversationsBtn: Object.freeze({
    en: 'Clear ALL',
    'zh-HK': '全部清除',
    'zh-CN': '全部清除',
  }),
  clearingConversations: Object.freeze({
    en: 'Clearing…',
    'zh-HK': '清除中…',
    'zh-CN': '清除中…',
  }),
  clearConversationsConfirmWarning: Object.freeze({
    en: 'Danger: This permanently deletes ALL Gemini conversations on this Google account across web, mobile, and API. It cannot be undone.',
    'zh-HK': '危險：這會永久刪除此 Google 帳號在網頁、手機及 API 上的所有 Gemini 對話，且無法復原。',
    'zh-CN': '危险：这将永久删除此 Google 账号在网页、手机及 API 上的所有 Gemini 对话，且无法恢复。',
  }),
  clearConversationsConfirmWarningCount: Object.freeze({
    en: 'Danger: This permanently deletes {count} Gemini conversations on this Google account across web, mobile, and API. It cannot be undone.',
    'zh-HK': '危險：這會永久刪除此 Google 帳號在網頁、手機及 API 上的 {count} 筆 Gemini 對話，且無法復原。',
    'zh-CN': '危险：这将永久删除此 Google 账号在网页、手机及 API 上的 {count} 条 Gemini 对话，且无法恢复。',
  }),
  clearConversationsConfirmWarningCountTruncated: Object.freeze({
    en: 'Danger: This permanently deletes {count}+ Gemini conversations on this Google account across web, mobile, and API. It cannot be undone.',
    'zh-HK': '危險：這會永久刪除此 Google 帳號在網頁、手機及 API 上的 {count}+ 筆 Gemini 對話，且無法復原。',
    'zh-CN': '危险：这将永久删除此 Google 账号在网页、手机及 API 上的 {count}+ 条 Gemini 对话，且无法恢复。',
  }),
  clearConversationsConfirmBtn: Object.freeze({
    en: 'Confirm Clear ALL',
    'zh-HK': '確認全部清除',
    'zh-CN': '确认全部清除',
  }),
});

export const SERIALIZED_I18N = JSON.stringify(ACCOUNT_APP_I18N).replace(/<\//g, '<\\/');
