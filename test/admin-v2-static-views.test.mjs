import test from 'node:test';
import assert from 'node:assert/strict';
import { source, css, plain, fixture } from './helpers/admin-v2-static-helpers.mjs';

test('routing and observed model evidence stay separate; absent readiness is unknown', () => {
  const f = fixture();
  assert.equal(f.localRoutingState().ready, null);
  assert.equal(f.localRoutingState().label, 'Local routing not supplied');
  f.S.overview = { ready: true };
  assert.equal(f.localRoutingState().ready, true);
  assert.equal(f.modelEvidence([{ modelStates: { model: { state: 'unverified' } } }]).verified, 0);
  const at = 1700000000000;
  assert.equal(f.modelEvidence([{ modelStates: { model: { state: 'verified', checkedAt: at } } }]).latestVerifiedAt, at);
  assert.equal(f.modelEvidence([{ modelStates: { model: { state: 'verified' } } }]).latestVerifiedAt, null);
});

test('human-readable units never replace or round the original millisecond value', () => {
  const f = fixture();
  assert.equal(f.readableMilliseconds(92000), '92000 ms = 92 s = 1.53 min');
  assert.equal(f.readableMilliseconds(1234), '1234 ms = 1.234 s = 0.02 min');
  assert.equal(f.readableMilliseconds(3600000), '3600000 ms = 3600 s = 60 min = 1 h');
  assert.equal(f.readableMilliseconds(''), 'Enter whole milliseconds.');
});

test('daily quota identity uses normalized labels only, never array order or paths', () => {
  const { quotaRowIdentity, orderedQuotaRows } = fixture();
  const rows = [{ label: 'Weekly limit', sourcePath: 'getUsageInfo.3[0]' }, { label: 'Current usage', sourcePath: 'getUsageInfo.3[1]' }];
  assert.deepEqual(rows.map(quotaRowIdentity), ['weekly', 'current']);
  assert.deepEqual(orderedQuotaRows(rows).map(r => r.label), ['Current usage', 'Weekly limit']);
  assert.deepEqual(orderedQuotaRows([{ label: 'Extra bucket' }, ...rows]).map(r => r.label), ['Current usage', 'Weekly limit', 'Extra bucket']);
  assert.deepEqual(rows.reverse().map(quotaRowIdentity), ['current', 'weekly']);
  assert.equal(quotaRowIdentity({ label: ' CURRENT  USAGE ' }), 'current');
  assert.equal(quotaRowIdentity({ label: 'Unidentified', sourcePath: 'getUsageInfo.3[0]' }), null);
  assert.equal(quotaRowIdentity({ sourcePath: 'getUsageInfo.3[1]' }), null);
});

test('rejected technical status labels and age-based warning badges are removed, not merely hidden', () => {
  assert.doesNotMatch(source, /Google reported|\bCached\b|\bStale\b|快取|過時/);
  assert.doesNotMatch(source, /quotaStale/);
  assert.doesNotMatch(css, /data-state=stale/);
  assert.match(source, /Showing previous values/);
});

test('cooldown attention category and Sign-in needed filter stay consistent with account status', () => {
  const f = fixture();
  const future = new Date(Date.now() + 60000).toISOString();
  const past = new Date(Date.now() - 60000).toISOString();
  const accounts = [
    { id: 'acc-ready', label: 'Ready', enabled: true, status: 'ready', authenticationStatus: 'signed_in', cooldownUntil: past },
    { id: 'acc-status-cooldown', label: 'Status cooldown', enabled: true, status: 'cooldown', authenticationStatus: 'signed_in' },
    { id: 'acc-until-cooldown', label: 'Until cooldown', enabled: true, status: 'ready', authenticationStatus: 'signed_in', cooldownUntil: future },
    { id: 'acc-auth-error', label: 'Auth error', enabled: true, status: 'auth_error', authenticationStatus: 'auth_error' },
    { id: 'acc-login-req', label: 'Login required', enabled: true, status: 'login_required', authenticationStatus: 'login_required' },
    { id: 'acc-disabled-auth', label: 'Disabled auth', enabled: false, status: 'disabled', authenticationStatus: 'auth_error', cooldownUntil: future },
  ];

  assert.equal(f.accountCoolingDown(accounts[0]), false);
  assert.equal(f.accountCoolingDown(accounts[1]), true);
  assert.equal(f.accountCoolingDown(accounts[2]), true);
  assert.equal(f.accountCoolingDown(accounts[5]), false);

  assert.ok(f.accountAttentionReasons(accounts[1]).some(r => r.key === 'cooldown' && r.category === 'pause'));
  assert.ok(f.accountAttentionReasons(accounts[2]).some(r => r.key === 'cooldown' && r.category === 'pause'));
  assert.equal(f.accountAttentionReasons(accounts[0]).some(r => r.category === 'pause'), false);

  f.S.accounts = accounts;
  f.S.accountCategory = 'pause';
  assert.deepEqual(f.filteredAccounts().map(a => a.id), ['acc-status-cooldown', 'acc-until-cooldown']);

  f.S.accountCategory = '';
  f.S.accountStatus = 'login_required';
  assert.deepEqual(f.filteredAccounts().map(a => a.id), ['acc-auth-error', 'acc-login-req']);

  const qRow = pct => ({ source: 'official', provider: 'google-robin', status: 'ok', usageRows: [{ label: 'Current usage', providerPercent: pct, percentMeaning: 'used', timestampMeaning: 'window_refresh', providerTimestamp: '2026-11-14T12:00:00.000Z' }] });
  f.S.accounts = [
    { id: 'ready-1', enabled: true, status: 'ready', authenticationStatus: 'signed_in', quota: qRow(16), modelStates: {} },
    { id: 'ready-2', enabled: true, status: 'ready', authenticationStatus: 'signed_in', quota: qRow(25), modelStates: {} },
    { id: 'paused', enabled: true, status: 'cooldown', authenticationStatus: 'signed_in', cooldownUntil: new Date(Date.now() + 60000).toISOString(), quota: qRow(34), modelStates: {} },
    { id: 'freshness', enabled: true, status: 'ready', authenticationStatus: 'signed_in', quota: { source: 'official', status: 'error', usageRows: [] }, modelStates: {} },
    { id: 'disabled-healthy', enabled: false, status: 'disabled', authenticationStatus: 'signed_in', quota: qRow(90), modelStates: {} },
    { id: 'disabled-login', enabled: false, status: 'login_required', authenticationStatus: 'login_required', quota: qRow(99), modelStates: {} },
  ];
  f.S.accountStatus = '';
  f.S.accountQuickFilter = 'ready';
  assert.deepEqual(f.filteredAccounts().map(a => a.id), ['ready-1', 'ready-2', 'freshness']);
  f.S.accountQuickFilter = 'attention';
  assert.deepEqual(f.filteredAccounts().map(a => a.id), ['paused', 'freshness', 'disabled-login']);
  assert.equal(f.accountHasAttention(f.S.accounts[4]), false);
  const summary = f.poolCurrentWindowSummary();
  assert.equal(summary.avgUsed, 25);
  assert.deepEqual([...summary.usages], [16, 25, 34]);
  f.S.accounts = [f.S.accounts[4]];
  assert.equal(f.poolCurrentWindowSummary().avgUsed, 90);
});

test('modelStateLabel localizes all model verification states in English and Traditional Chinese', () => {
  const f = fixture();
  f.S.lang = 'en';
  assert.equal(f.modelStateLabel('unverified'), 'Not verified');
  assert.equal(f.modelStateLabel('verified'), 'Last verified');
  assert.equal(f.modelStateLabel('rejected'), 'Previous upstream rejection');
  assert.equal(f.modelStateLabel('blocked'), 'Previous account rejection (historical)');
  f.S.lang = 'zh-HK';
  assert.equal(f.modelStateLabel('unverified'), '未驗證');
  assert.equal(f.modelStateLabel('verified'), '曾成功驗證');
  assert.equal(f.modelStateLabel('rejected'), '曾被上游拒絕');
  assert.equal(f.modelStateLabel('blocked'), '過往帳戶拒絕紀錄');
});

test('account drawer-only contract removes inline detail remnants and syncs hash deep links', () => {
  for (const legacy of ['data-account-details', 'daily-details', 'data-quota-scope', 'Inspect →', '側欄檢視 →']) {
    assert.equal(source.includes(legacy), false, `source still contains ${legacy}`);
    assert.equal(css.includes(legacy), false, `css still contains ${legacy}`);
  }
  const f = fixture();
  f.S.authenticated = true;
  f.location.hash = '#accounts?account=acc_1&model=gemini-argon';
  f.applyRouteFromHash();
  assert.equal(f.S.route, 'accounts');
  assert.equal(f.S.selectedAccountId, 'acc_1');
  assert.equal(f.S.deepLink.model, 'gemini-argon');
  assert.deepEqual(JSON.parse(JSON.stringify(f.S.drawerReturnFocus)), {
    selector: '[data-action="open-drawer"][data-id="acc_1"]',
    inDrawer: false,
  });

  f.closeAccountDrawer(true);
  assert.equal(f.S.selectedAccountId, '');
  assert.equal(f.S.deepLink.account, '');
  assert.equal(f.S.deepLink.model, '');
  assert.equal(f.location.hash, '#accounts');

  f.S.accounts = [{ id: 'acc_1' }, { id: 'acc_2' }];
  f.openAccountDrawer('acc_2');
  assert.equal(f.S.selectedAccountId, 'acc_2');
  assert.equal(f.location.hash, '#accounts?account=acc_2');

  f.location.hash = '#accounts?account=acc_new&model=gemini-argon';
  f.applyRouteFromHash();
  f.renderAccountDrawer();
  assert.equal(f.S.selectedAccountId, 'acc_new');
  assert.equal(f.S.pendingAccountLookup, 'acc_new');
  assert.equal(f.location.hash, '#accounts?account=acc_new&model=gemini-argon');

  f.S.accounts = [{ id: 'acc_1' }, { id: 'acc_new' }];
  f.S.pendingAccountLookup = '';
  f.renderAccountDrawer();
  assert.equal(f.nodesById.get('account-drawer')?.hidden, false);
  assert.equal(f.S.selectedAccountId, 'acc_new');

  f.location.hash = '#accounts?account=acc_missing';
  f.applyRouteFromHash();
  f.renderAccountDrawer();
  assert.equal(f.S.selectedAccountId, 'acc_missing');
  f.S.pendingAccountLookup = '';
  f.renderAccountDrawer();
  assert.equal(f.S.selectedAccountId, '');
  assert.equal(f.location.hash, '#accounts');
  assert.equal(f.nodesById.get('account-drawer')?.hidden, true);

  f.location.hash = '#settings?account=acc_1';
  f.applyRouteFromHash();
  f.renderAccountDrawer();
  assert.equal(f.S.route, 'settings');
  assert.equal(f.S.selectedAccountId, '');
  assert.equal(f.S.deepLink.account, '');
  assert.equal(f.nodesById.get('app')?.inert, false);
});

test('account deep-link lookup survives prior errors, failed older refreshes, and failed lookup retries until authoritative response', async () => {
  let overviewHandler;
  let accountsHandler;
  const f = fixture(false, async url => {
    if (url === '/admin/api/overview') return overviewHandler();
    if (url === '/admin/api/accounts') return accountsHandler();
    throw Error(`Unexpected URL ${url}`);
  });
  const okOverview = accounts => ({
    ok: true,
    status: 200,
    json: async () => ({
      version: '1.0.0',
      models: ['gemini-argon', 'gemini-helium', 'gemini-helium-low', 'gemini-auto'],
      accounts,
      requests: [],
      sessions: [],
      failovers: [],
      audit: [],
      metrics: { requests: 0, errors: 0, active: 0, successRate: null, p50Ms: null, p95Ms: null },
      settings: {},
    }),
  });
  const okAccounts = accounts => ({ ok: true, status: 200, json: async () => ({ accounts }) });
  const fail503 = () => ({ ok: false, status: 503, json: async () => ({ error: { code: 'UPSTREAM_UNAVAILABLE' } }) });

  try {
    f.S.authenticated = true;
    f.S.csrf = 'fixture-csrf';
    f.S.route = 'accounts';
    f.S.accounts = [{ id: 'acc_1' }];
    f.S.overview = (await okOverview(f.S.accounts).json());

    // 1. Older in-flight refresh fails after navigating to a new account deep link queued a successor refresh.
    let releaseFirstOverview;
    let firstOverviewSeen;
    const firstOverviewGate = new Promise(resolve => { releaseFirstOverview = resolve; });
    const firstOverviewReached = new Promise(resolve => { firstOverviewSeen = resolve; });
    let queuedDone;
    const queuedFinished = new Promise(resolve => { queuedDone = resolve; });
    let overviewCalls = 0;
    const accountsWithNew = [{ id: 'acc_1' }, { id: 'acc_new', modelStates: { 'gemini-argon': { state: 'unverified' } } }];
    overviewHandler = async () => {
      overviewCalls++;
      if (overviewCalls === 1) {
        firstOverviewSeen();
        await firstOverviewGate;
        return fail503();
      }
      return okOverview(accountsWithNew);
    };
    accountsHandler = async () => {
      try { return okAccounts(accountsWithNew); } finally { setImmediate(queuedDone); }
    };

    const inFlight = f.refresh();
    await firstOverviewReached;
    f.location.hash = '#accounts?account=acc_new&model=gemini-argon';
    f.applyRouteFromHash();
    f.renderAccountDrawer();
    await f.refresh(); // Sets S.refreshQueued = true while first refresh is still in flight.
    releaseFirstOverview();
    await inFlight;
    await queuedFinished;
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(f.S.error, '');
    assert.equal(f.S.selectedAccountId, 'acc_new');
    assert.equal(f.S.deepLink.model, 'gemini-argon');
    assert.equal(f.location.hash, '#accounts?account=acc_new&model=gemini-argon');
    assert.equal(f.nodesById.get('account-drawer')?.hidden, false);

    // 2. Prior S.error exists when a new deep link is applied before refresh() runs.
    const accountsWithPrior = [...accountsWithNew, { id: 'acc_prior', modelStates: { 'gemini-argon': { state: 'unverified' } } }];
    overviewHandler = async () => okOverview(accountsWithPrior);
    accountsHandler = async () => okAccounts(accountsWithPrior);
    f.S.error = 'Prior refresh error';
    f.location.hash = '#accounts?account=acc_prior&model=gemini-argon';
    f.applyRouteFromHash();
    f.renderAccountDrawer();
    f.focusRouteTarget();
    assert.equal(f.S.selectedAccountId, 'acc_prior');
    assert.equal(f.S.pendingAccountLookup, 'acc_prior');
    assert.equal(f.location.hash, '#accounts?account=acc_prior&model=gemini-argon');
    await f.refresh();
    assert.equal(f.S.error, '');
    assert.equal(f.S.selectedAccountId, 'acc_prior');
    assert.equal(f.nodesById.get('account-drawer')?.hidden, false);

    // 3. Lookup refresh itself fails, then Retry succeeds.
    const accountsWithRetry = [...accountsWithPrior, { id: 'acc_retry', modelStates: { 'gemini-argon': { state: 'unverified' } } }];
    f.location.hash = '#accounts?account=acc_retry&model=gemini-argon';
    f.applyRouteFromHash();
    overviewHandler = async () => fail503();
    await f.refresh();
    assert.ok(f.S.error);
    assert.equal(f.S.selectedAccountId, 'acc_retry');
    assert.equal(f.S.pendingAccountLookup, 'acc_retry');
    assert.equal(f.S.pendingRouteFocus, true);
    assert.equal(f.location.hash, '#accounts?account=acc_retry&model=gemini-argon');
    assert.equal(f.nodesById.get('account-drawer')?.hidden, true);
    assert.equal(f.nodesById.get('app')?.inert, false);

    overviewHandler = async () => okOverview(accountsWithRetry);
    accountsHandler = async () => okAccounts(accountsWithRetry);
    await f.refresh();
    assert.equal(f.S.error, '');
    assert.equal(f.S.pendingAccountLookup, '');
    assert.equal(f.S.selectedAccountId, 'acc_retry');
    assert.equal(f.nodesById.get('account-drawer')?.hidden, false);
    assert.equal(f.location.hash, '#accounts?account=acc_retry&model=gemini-argon');

    // 4. Authoritative absence clears selection and hash.
    f.location.hash = '#accounts?account=acc_absent';
    f.applyRouteFromHash();
    overviewHandler = async () => okOverview([{ id: 'acc_1' }]);
    accountsHandler = async () => okAccounts([{ id: 'acc_1' }]);
    await f.refresh();
    assert.equal(f.S.pendingAccountLookup, '');
    assert.equal(f.S.selectedAccountId, '');
    assert.equal(f.S.deepLink.account, '');
    assert.equal(f.location.hash, '#accounts');
    assert.equal(f.nodesById.get('account-drawer')?.hidden, true);
  } finally {
    clearInterval(f.S.timer);
  }
});

test('accountRoutingLabel distinguishes concurrency saturation, sign-in required, policy exclusion, cooldown, and unexplained ineligibility in en and zh-HK', () => {
  const f = fixture();
  const futureCooldown = new Date(Date.now() + 60000).toISOString();
  const cases = [
    ['at capacity with authoritative routingEligible: false', { enabled: true, authenticationStatus: 'signed_in', status: 'ready', routingAllowed: true, routingEligible: false, inFlight: 2 }, false, 'Busy (at per-account in-flight limit)', '忙碌中（已達單一帳戶並行上限）'],
    ['at capacity fallback without routingEligible field', { enabled: true, authenticationStatus: 'signed_in', status: 'ready', inFlight: 2 }, false, 'Busy (at per-account in-flight limit)', '忙碌中（已達單一帳戶並行上限）'],
    ['eligible with 1 in-flight request', { enabled: true, authenticationStatus: 'signed_in', status: 'ready', routingAllowed: true, routingEligible: true, inFlight: 1 }, true, 'Eligible for requests', '可用於請求'],
    ['sign-in required', { enabled: true, authenticationStatus: 'login_required', status: 'login_required', routingAllowed: true, routingEligible: false, inFlight: 0 }, false, 'Unavailable until signed in', '需登入後方可使用'],
    ['auth error', { enabled: true, authenticationStatus: 'auth_error', status: 'auth_error', routingAllowed: true, routingEligible: false, inFlight: 0 }, false, 'Unavailable until signed in', '需登入後方可使用'],
    ['excluded by routing policy', { enabled: true, authenticationStatus: 'signed_in', status: 'ready', routingAllowed: false, routingEligible: false, inFlight: 0 }, false, 'Excluded by routing policy (not used for requests)', '被路由政策排除（不會用於請求）'],
    ['disabled locally', { enabled: false, authenticationStatus: 'signed_in', status: 'disabled', routingAllowed: true, routingEligible: false, inFlight: 0 }, false, 'Disabled locally', '本機已停用'],
    ['cooldown pause', { enabled: true, authenticationStatus: 'signed_in', status: 'cooldown', cooldownUntil: futureCooldown, routingAllowed: true, routingEligible: false, inFlight: 0 }, false, 'Paused (cooldown)', '暫停（冷卻中）'],
    ['unexplained ineligibility while signed in with 0 in flight', { enabled: true, authenticationStatus: 'signed_in', status: 'unknown', routingAllowed: true, routingEligible: false, inFlight: 0 }, false, 'Not currently eligible for new requests', '目前未能接收新請求'],
  ];

  for (const [name, account, eligible, en, zh] of cases) {
    assert.equal(f.accountRoutingEligible(account), eligible, `${name}: eligibility`);
    f.S.lang = 'en';
    assert.equal(f.accountRoutingLabel(account), en, `${name}: en`);
    f.S.lang = 'zh-HK';
    assert.equal(f.accountRoutingLabel(account), zh, `${name}: zh-HK`);
  }

  const demoOverview = f.makeDemo();
  assert.equal(demoOverview.accounts[0].id, 'acct_primary');
  assert.equal(demoOverview.accounts[0].inFlight, 2);
  assert.equal(demoOverview.accounts[0].routingEligible, false);
  assert.equal(demoOverview.accounts[1].routingEligible, true);
  assert.equal(demoOverview.accounts[2].routingEligible, true);
  assert.equal(demoOverview.accounts[3].routingEligible, false);
});

test('demo.ready derives dynamically from eligible accounts across makeDemo, setDemoScenario and demoApi mutations', async (t) => {
  const f = fixture(true);
  f.S.authenticated = true;
  t.after(() => {
    f.S.authenticated = false;
    clearInterval(f.S.timer);
  });

  // Initial overview/diagnostics reflect eligible accounts (secondary + reserve).
  let overview = await f.demoApi('/overview', 'GET');
  let diag = await f.demoApi('/diagnostics', 'GET');
  assert.equal(overview.ready, true);
  assert.equal(diag.ready, true);
  assert.equal(overview.modelTelemetry.zeroPromptLogging, true);
  assert.ok(overview.modelTelemetry.byModel['gemini-helium'].requests > 0);
  assert.ok(overview.accounts[0].modelTelemetry['gemini-helium'].requests > 0);
  assert.equal(diag.modelTelemetry.byModel['gemini-helium'].requests, overview.modelTelemetry.byModel['gemini-helium'].requests);

  // Disabling the two routing-eligible accounts flips ready to false on both overview & diagnostics.
  await f.demoApi('/accounts/acct_secondary', 'PATCH', { enabled: false });
  assert.equal((await f.demoApi('/overview', 'GET')).ready, true);
  await f.demoApi('/accounts/acct_reserve', 'PATCH', { enabled: false });
  overview = await f.demoApi('/overview', 'GET');
  diag = await f.demoApi('/diagnostics', 'GET');
  assert.equal(overview.ready, false);
  assert.equal(diag.ready, false);

  // Re-enabling an eligible account flips ready back to true; deleting it flips ready to false.
  await f.demoApi('/accounts/acct_reserve', 'PATCH', { enabled: true });
  assert.equal((await f.demoApi('/diagnostics', 'GET')).ready, true);
  await f.demoApi('/accounts/acct_reserve', 'DELETE');
  assert.equal((await f.demoApi('/overview', 'GET')).ready, false);
  assert.equal((await f.demoApi('/diagnostics', 'GET')).ready, false);

  // Empty scenario zeroes telemetry and derives ready = false.
  f.setDemoScenario('empty');
  const emptyOverview = await f.demoApi('/overview', 'GET');
  const emptyDiag = await f.demoApi('/diagnostics', 'GET');
  assert.equal(emptyOverview.ready, false);
  assert.equal(emptyDiag.ready, false);
  assert.equal(emptyOverview.modelTelemetry.byModel['gemini-helium'].requests, 0);

  // Auth scenario derives ready from remaining eligible reserve account, then flips to false when disabled.
  f.setDemoScenario('auth');
  let authOverview = await f.demoApi('/overview', 'GET');
  assert.equal(authOverview.ready, authOverview.accounts.some(f.accountRoutingEligible));
  assert.equal(authOverview.ready, true);
  await f.demoApi('/accounts/acct_reserve', 'PATCH', { enabled: false });
  f.S.authenticated = false;
  authOverview = await f.demoApi('/overview', 'GET');
  assert.equal(authOverview.ready, false);
  assert.equal((await f.demoApi('/diagnostics', 'GET')).ready, false);
  clearInterval(f.S.timer);
});

test('overviewModelTelemetry and accountModelTelemetryView render bilingual metadata-only telemetry', () => {
  const f = fixture(true);
  f.S.overview = f.makeDemo();
  f.S.accounts = f.S.overview.accounts;

  assert.equal(f.formatBytes(0), '0 B');
  assert.equal(f.formatBytes(512), '512 B');
  assert.equal(f.formatBytes(1536), '1.5 KB');
  assert.equal(f.formatBytes(1048576), '1 MB');
  assert.equal(f.formatBytes(null), '—');

  f.S.lang = 'en';
  f.createdTexts.length = 0;
  f.overviewModelTelemetry();
  f.accountModelTelemetryView(f.S.accounts[0]);
  const enJoined = f.createdTexts.join('\n');
  assert.match(enJoined, /Model Traffic & Reliability/);
  assert.match(enJoined, /Metadata only · Zero prompt logging/);
  assert.match(enJoined, /Per-Model Traffic & Errors/);
  assert.match(enJoined, /gemini-helium/);
  assert.match(enJoined, /Soft error/);

  f.S.lang = 'zh-HK';
  f.createdTexts.length = 0;
  f.overviewModelTelemetry();
  f.accountModelTelemetryView(f.S.accounts[0]);
  const zhJoined = f.createdTexts.join('\n');
  assert.match(zhJoined, /模型流量與穩定性分佈/);
  assert.match(zhJoined, /僅統計中繼資料 · 零提示詞日誌/);
  assert.match(zhJoined, /各模型流量與錯誤分佈/);
  assert.match(zhJoined, /軟錯誤/);
});

test("upstream error evidence shows GOAWAY provenance without an undefined reset code", () => {
  const f = fixture();
  f.S.lang = "en";
  // Session GOAWAY(0) draining past our stream: no RST_STREAM code exists at all.
  f.createdTexts.length = 0;
  f.upstreamErrorView({ upstreamHttpStatus: 200, grpcStatus: null, http2GoawayCode: 0, http2FailureScope: "session" }, 502);
  const goawayOnly = f.createdTexts.join("\n");
  assert.match(goawayOnly, /HTTP\/2 GOAWAY 0/);
  assert.doesNotMatch(goawayOnly, /undefined/);
  assert.match(goawayOnly, /Session-level GOAWAY/);

  // Bare stream reset keeps the existing RST_STREAM contract and DOM hook.
  f.createdTexts.length = 0;
  f.upstreamErrorView({ upstreamHttpStatus: 200, grpcStatus: null, http2ResetCode: 11, http2FailureScope: "stream" }, 502);
  const streamReset = f.createdTexts.join("\n");
  assert.match(streamReset, /HTTP\/2 RST_STREAM 11/);
  assert.doesNotMatch(streamReset, /GOAWAY/);

  // Session GOAWAY with a reset code prefers the session-level provenance.
  f.createdTexts.length = 0;
  f.upstreamErrorView({ upstreamHttpStatus: 200, grpcStatus: null, http2ResetCode: 11, http2GoawayCode: 11, http2GoawayReason: "too_many_pings", http2FailureScope: "session", pingSentCount: 23, lastApplicationDataAgoMs: 58000, transportElapsedMs: 345000 }, 502);
  const session = f.createdTexts.join("\n");
  assert.match(session, /HTTP\/2 GOAWAY 11/);
  assert.doesNotMatch(session, /RST_STREAM/);
  assert.match(session, /23/);
  assert.match(session, /too_many_pings/);
});

test("prefixCacheStatsText displays bypass/eviction counters and both global and per-API-key cursor caps in EN, zh-HK, and zh-CN", () => {
  const f = fixture();
  const sample = { hits: 12, misses: 1, seeds: 13, fallbacks: 0, bypasses: 3, evictions: 2, savedWireBytes: 4096, entries: 12, maxEntries: 256, maxEntriesPerOwner: 32 };
  f.S.lang = "en";
  assert.match(f.prefixCacheStatsText(sample), /0 fallbacks · 3 bypasses · 2 evictions · /);
  assert.match(f.prefixCacheStatsText(sample), /12\/256 cursors · 32 per API key/);
  f.S.lang = "zh-HK";
  assert.match(f.prefixCacheStatsText(sample), /3 次略過 · 2 次淘汰/);
  assert.match(f.prefixCacheStatsText(sample), /游標 12\/256 · 每把 API 金鑰上限 32/);
  f.S.lang = "zh-CN";
  assert.match(f.prefixCacheStatsText(sample), /3 次跳过 · 2 次淘汰/);
  assert.match(f.prefixCacheStatsText(sample), /游标 12\/256 · 每把 API 密钥上限 32/);
  // Fallback when older snapshot omits maxEntriesPerOwner and the new counters.
  f.S.lang = "en";
  assert.match(f.prefixCacheStatsText({ entries: 4, maxEntries: 4 }), /0 bypasses · 0 evictions/);
  assert.match(f.prefixCacheStatsText({ entries: 4, maxEntries: 4 }), /4\/4 cursors · 4 per API key/);
});

test("prefix cache help discloses that enabling it overrides store:false in all three languages and no longer promises a fixed quota saving", () => {
  assert.match(source, /Enabling this option overrides store: false for continuation caching only \(store: true still returns HTTP 400\)/);
  assert.match(source, /啟用此選項會忽略 store: false，但僅用於續接控制碼（store: true 仍然回傳 HTTP 400）/);
  assert.match(source, /启用此选项会忽略 store: false，但仅用于续接句柄（store: true 仍返回 HTTP 400）/);
  assert.doesNotMatch(source, /78[–-]85%/);
});

test('GitHub star prompt shows only for real active workspaces and stays permanently dismissed', () => {
  const f = fixture(false);
  assert.equal(f.GITHUB_REPO_URL, 'https://github.com/ShawTim/gemini-app2api');
  // Hidden before overview loads or on empty workspace with no signed-in accounts / activity
  f.S.overview = null;
  assert.equal(f.shouldShowStarPrompt(), false);
  f.S.overview = { accounts: [], metrics: { totalRequests: 0 }, requests: [] };
  f.S.accounts = [];
  assert.equal(f.shouldShowStarPrompt(), false);
  // Shown once an account is signed in (ready)
  f.S.accounts = [{ id: 'acc-1', status: 'ready' }];
  assert.equal(f.shouldShowStarPrompt(), true);
  // Shown even with no ready account if gateway has served requests
  f.S.accounts = [{ id: 'acc-1', status: 'login_required' }];
  f.S.overview = { accounts: f.S.accounts, metrics: { totalRequests: 3 }, requests: [] };
  assert.equal(f.shouldShowStarPrompt(), true);
  // Dismissing hides permanently
  f.dismissStarPrompt();
  assert.equal(f.S.starPromptDismissed, true);
  assert.equal(f.shouldShowStarPrompt(), false);
  // Demo mode never shows the star prompt banner
  const demo = fixture(true);
  demo.S.overview = demo.makeDemo();
  demo.S.accounts = demo.S.overview.accounts;
  assert.equal(demo.shouldShowStarPrompt(), false);
});

test('Carbon is the fourth model: demo lists it, plan-gated on Free/Plus with its own wording, short chip label, snippets keep Neon as default', () => {
  const f = fixture(true);
  f.S.overview = f.makeDemo();
  f.S.accounts = f.S.overview.accounts;
  assert.deepEqual(plain(f.S.overview.models), ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto']);
  assert.deepEqual(Object.keys(f.S.overview.modelTelemetry.byModel), plain(f.S.overview.models));
  assert.ok(f.S.overview.accounts[0].modelTelemetry['gemini-auto'].requests > 0, 'demo shows Auto telemetry');
  const [primary, secondary, reserve] = f.S.accounts;
  // Demo Pro and unknown accounts are not plan-excluded; Plus demo account is excluded from both Neon and Carbon.
  assert.equal(f.modelExcludedByPlan(primary, 'gemini-carbon'), false);
  assert.equal(f.modelExcludedByPlan(primary, 'gemini-neon'), false);
  assert.equal(f.modelExcludedByPlan(secondary, 'gemini-carbon'), false);
  assert.deepEqual(plain(reserve.planExcludedModels), ['gemini-neon', 'gemini-carbon']);
  assert.equal(f.modelExcludedByPlan(reserve, 'gemini-carbon'), true);
  assert.equal(f.modelExcludedByPlan(reserve, 'gemini-neon'), true);
  // Both Neon and Carbon use unified Pro/Ultra wording across every language.
  f.S.lang = 'en';
  assert.equal(f.planExcludedLabel('gemini-carbon'), 'Requires Pro / Ultra · not routed');
  assert.equal(f.planExcludedLabel('gemini-neon'), 'Requires Pro / Ultra · not routed');
  f.S.lang = 'zh-HK';
  assert.equal(f.planExcludedLabel('gemini-carbon'), '需 Pro / Ultra 方案 · 不路由');
  assert.equal(f.planExcludedLabel('gemini-neon'), '需 Pro / Ultra 方案 · 不路由');
  f.S.lang = 'zh-CN';
  assert.equal(f.planExcludedLabel('gemini-carbon'), '需 Pro / Ultra 方案 · 不路由');
  assert.equal(f.planExcludedLabel('gemini-neon'), '需 Pro / Ultra 方案 · 不路由');
  // Short chip label is "carbon"; model ids from outside (__proto__, constructor, prototype) never hit an inherited property.
  f.S.lang = 'en';
  f.createdTexts.length = 0;
  f.accountModelChips(reserve);
  for (const label of ['neon', 'carbon', 'helium', 'auto']) assert.ok(f.createdTexts.includes(label), `chip ${label}`);
  const hostile = ['__proto__', 'constructor', 'prototype'];
  f.S.overview.models = [...hostile, 'gemini-carbon'];
  f.createdTexts.length = 0;
  f.accountModelChips(reserve);
  for (const id of hostile) { assert.ok(f.createdTexts.includes(id), `chip ${id}`); assert.equal(f.modelExcludedByPlan(reserve, id), false); }
  assert.ok(f.createdTexts.includes('carbon'));
  // Client examples: Neon stays the default and Carbon is only mentioned in one comment line, with no figures.
  const cline = f.presetSnippetText('cline');
  assert.match(cline, /"openAiModelId": "gemini-neon"/);
  assert.match(cline, /Google AI Pro \/ Ultra:\s+gemini-carbon\n/);
  assert.equal((cline.match(/gemini-carbon/g) || []).length, 1);
  assert.match(f.presetSnippetText('codex'), /^model = "gemini-neon"/);
  assert.doesNotMatch(f.presetSnippetText('curl'), /carbon/);
  for (const [lang, needle] of [['en', /appends \/v1\/messages/], ['zh-HK', /切勿加上 \/v1/], ['zh-CN', /自动附加 \/v1\/messages/]]) {
    f.S.lang = lang; f.S.snippet = 'claude'; f.S.clientModel = '';
    for (const s of [f.presetSnippetText('claude'), f.snippet()]) {
      assert.match(s, needle); assert.match(s, /ANTHROPIC_BASE_URL="http:\/\/fixture\.invalid"\n[\s\S]*<YOUR_GATEWAY_API_KEY>[\s\S]*ANTHROPIC_MODEL="gemini-neon"/);
      assert.match(s, /claude-opus-\*.*claude-sonnet-\*.*claude-haiku-\*/); assert.doesNotMatch(s, /\/v1\/v1|fixture\.invalid\/v1/);
    }
  }
  const vals = n => [n?.value, ...(n?.children || []).flatMap(vals)].filter(v => typeof v === 'string' && v.startsWith('http://'));
  for (const [tab, exp] of [['curl', 'http://fixture.invalid/v1'], ['claude', 'http://fixture.invalid']]) {
    f.S.authenticated = true; f.S.route = 'models'; f.S.snippet = tab; f.S.starPromptDismissed = false; f.dismissStarPrompt(); assert.deepEqual(vals(f.nodesById.get('app')), [exp, 'http://fixture.invalid/mcp']);
  }
  // Five telemetry cards never leave an orphan: 2 columns by default with an spanning last card,
  // one row of five on very wide windows.
  assert.match(css, /\.telemetry-grid \{\s*display: grid;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(css, /\.telemetry-grid > :last-child:nth-child\(odd\) \{ grid-column: 1 \/ -1; \}/);
  assert.match(css, /@media \(min-width: 1700px\) \{\s*\.telemetry-grid \{ grid-template-columns: repeat\(5, minmax\(0, 1fr\)\); \}/);
});

test('subscription tier classifier, plan AND-filtering, plan search aliases, sorting, and dynamic document.title', () => {
  const f = fixture();
  const qRow = pct => ({ source: 'official', provider: 'google-robin', status: 'ok', usageRows: [{ label: 'Current usage', providerPercent: pct, percentMeaning: 'used' }] });
  const accounts = [
    { id: 'a-ultra', label: 'Zeta', enabled: true, status: 'ready', authenticationStatus: 'signed_in', subscription: { source: 'official', status: 'ok', tier: 'ultra_neon' }, quota: qRow(40) },
    { id: 'a-pro', label: 'Beta', enabled: true, status: 'ready', authenticationStatus: 'signed_in', subscription: { source: 'official', status: 'ok', tier: 'pro', promo: 'jio' }, quota: qRow(15) },
    { id: 'a-free', label: 'Alpha', enabled: true, status: 'cooldown', authenticationStatus: 'signed_in', subscription: { source: 'official', status: 'ok', tier: 'free', promo: 'student' }, quota: qRow(85) },
    { id: 'a-err', label: 'Gamma', enabled: true, status: 'ready', authenticationStatus: 'signed_in', subscription: { source: 'official', status: 'error', tier: 'pro' }, quota: { source: 'unknown', usageRows: [] } },
    { id: 'a-plus', label: 'Delta', enabled: true, status: 'ready', authenticationStatus: 'signed_in', subscription: { source: 'official', status: 'ok', tier: 'plus' }, quota: qRow(5) },
  ];
  assert.deepEqual(plain(f.SUBSCRIPTION_GROUP_ORDER), ['ultra', 'pro', 'plus', 'free', 'unknown']);
  assert.deepEqual(accounts.map(f.accountSubscriptionKey), ['ultra', 'pro', 'free', 'unknown', 'plus']);

  f.S.accounts = accounts;
  // AND composition: plan + quick filter + search
  f.S.accountPlan = 'pro';
  f.S.accountQuickFilter = 'ready';
  assert.deepEqual(f.filteredAccounts().map(a => a.id), ['a-pro']);
  f.S.accountQuery = 'jio';
  assert.deepEqual(f.filteredAccounts().map(a => a.id), ['a-pro']);
  f.S.accountQuery = 'student';
  assert.deepEqual(f.filteredAccounts().map(a => a.id), []);
  f.S.accountPlan = ''; f.S.accountQuickFilter = '';
  for (const [q, expected] of [['ultra', ['a-ultra']], ['plus', ['a-plus']], ['免費', ['a-free']], ['學生', ['a-free']], ['unknown', ['a-err']]]) {
    f.S.accountQuery = q;
    assert.deepEqual(f.filteredAccounts().map(a => a.id), expected, `search ${q}`);
  }
  f.S.accountQuery = '';
  f.S.accountSort = 'usage_asc';
  assert.deepEqual(plain(f.sortAccounts(accounts).map(a => a.id)), ['a-plus', 'a-pro', 'a-ultra', 'a-free', 'a-err']);
  f.S.accountSort = 'usage_desc';
  assert.deepEqual(plain(f.sortAccounts(accounts).map(a => a.id)), ['a-free', 'a-ultra', 'a-pro', 'a-plus', 'a-err']);
  f.S.accountSort = 'name';
  assert.deepEqual(plain(f.sortAccounts(accounts).map(a => a.id)), ['a-free', 'a-pro', 'a-plus', 'a-err', 'a-ultra']);

  // Dynamic SPA document.title (WCAG 2.4.2)
  f.S.authenticated = true; f.S.route = 'accounts'; f.S.lang = 'en';
  f.applyPreferences();
  assert.equal(f.document.title, 'Accounts · Gemini App2API');
  f.S.route = 'keys'; f.S.lang = 'zh-HK';
  f.applyPreferences();
  assert.equal(f.document.title, 'API 金鑰 · Gemini App2API');
  // Colloquial Cantonese cleanup & modern CSS guardrails
  assert.doesNotMatch(source, /呢個係閘道文字簽名規則/);
  assert.match(css, /scroll-padding-top:\s*var\(--sticky-offset/);
  assert.match(css, /--sticky-offset:\s*124px/);
  assert.match(css, /text-wrap:\s*balance/);
  assert.match(css, /content-visibility:\s*auto/);
});

test('request explorer filters (endpoint, prefixCache, 429/4xx/5xx, sort, label search), redacted bug reports, and reset countdown', () => {
  const f = fixture();
  f.S.accounts = [
    { id: 'acc_alpha', label: 'Alpha Work' },
    { id: 'acc_beta', label: 'Beta Personal' },
  ];
  f.S.overview = {
    version: '1.20.1',
    models: ['gemini-neon', 'gemini-helium'],
    requests: [
      { id: 'r1', at: '2026-12-23T01:00:00Z', path: '/v1/chat/completions', model: 'gemini-neon', accountId: 'acc_alpha', status: 200, durationMs: 400, continued: true, prefixCacheStatus: 'hit' },
      { id: 'r2', at: '2026-12-23T01:05:00Z', path: '/v1/responses', model: 'gemini-helium', accountId: 'acc_beta', status: 429, durationMs: 1200, errorCode: 'RATE_LIMITED', continued: false, prefixCacheStatus: 'bypass', prefixCacheBypassReason: 'media' },
      { id: 'r3', at: '2026-12-23T01:02:00Z', path: '/v1/images/generations', model: 'gemini-auto', accountId: 'acc_alpha', status: 502, durationMs: 2500, errorCode: 'UPSTREAM_UNAVAILABLE', continued: false },
      { id: 'r4', at: '2026-12-23T01:03:00Z', path: '/mcp', model: 'gemini-neon', accountId: 'acc_beta', status: 400, durationMs: 120, errorCode: 'INVALID_REQUEST', continued: false, prefixCacheStatus: 'seed' },
      { id: 'r5', at: '2026-12-23T01:04:00Z', path: '/v1/chat/completions', model: 'gemini-neon', accountId: 'acc_alpha', status: 200, durationMs: 900, errorCode: 'NATIVE_STREAM_RESET', outputIncomplete: true },
    ],
  };
  // Default newest sort orders by request start time `at` desc (even when completion order differs)
  assert.deepEqual(plain(f.filteredRequests().map(r => r.id)), ['r2', 'r5', 'r4', 'r3', 'r1']);
  // Account-label search
  f.S.filters.query = 'Alpha Work';
  assert.deepEqual(plain(f.filteredRequests().map(r => r.id)), ['r5', 'r3', 'r1']);
  f.S.filters.query = '';
  // Granular status: HTTP 200 + outputIncomplete is treated as error/incomplete, not success
  f.S.filters.status = 'success';
  assert.deepEqual(plain(f.filteredRequests().map(r => r.id)), ['r1']);
  f.S.filters.status = 'errors';
  assert.deepEqual(plain(f.filteredRequests().map(r => r.id)), ['r2', 'r5', 'r4', 'r3']);
  f.S.filters.status = '429';
  assert.deepEqual(plain(f.filteredRequests().map(r => r.id)), ['r2']);
  f.S.filters.status = '4xx';
  assert.deepEqual(plain(f.filteredRequests().map(r => r.id)), ['r2', 'r4']);
  f.S.filters.status = '5xx';
  assert.deepEqual(plain(f.filteredRequests().map(r => r.id)), ['r3']);
  f.S.filters.status = '';
  // Endpoint & prefix cache filters + slowest/fastest sort
  f.S.filters.endpoint = '/mcp'; assert.deepEqual(plain(f.filteredRequests().map(r => r.id)), ['r4']);
  f.S.filters.endpoint = '';
  f.S.filters.prefixCache = 'hit'; assert.deepEqual(plain(f.filteredRequests().map(r => r.id)), ['r1']);
  f.S.filters.prefixCache = 'bypass'; assert.deepEqual(plain(f.filteredRequests().map(r => r.id)), ['r2']);
  f.S.filters.prefixCache = '';
  f.S.filters.sort = 'slowest'; assert.deepEqual(plain(f.filteredRequests().map(r => r.id)), ['r3', 'r2', 'r5', 'r1', 'r4']);
  f.S.filters.sort = 'fastest'; assert.deepEqual(plain(f.filteredRequests().map(r => r.id)), ['r4', 'r1', 'r5', 'r2', 'r3']);
  f.S.filters.sort = 'newest'; f.S.filters.endpoint = 'messages';
  f.S.overview.requests.push({ id: 'r6', at: '2026-12-23T01:06:00Z', path: '/v1/messages?beta=1', status: 200 }, { id: 'r7', at: '2026-12-23T01:07:00Z', path: '/v1/messages/count_tokens', status: 200 });
  assert.deepEqual(plain(f.filteredRequests().map(r => [r.id, r.path])), [['r7', '/v1/messages/count_tokens'], ['r6', '/v1/messages']]);
  assert.equal(f.isNormalRequest({ path: '/v1/messages?beta=1' }), true); assert.equal(f.isNormalRequest({ path: '/v1/messages/count_tokens' }), false);
  assert.ok(f.makeDemo().requests.some(r => r.path === '/v1/messages'));

  // Redacted bug report strips secrets, Google OAuth tokens, raw UA canary, prefixCache.accounts & account IDs
  const md = f.formatRedactedBugReport({
    version: '1.20.1', mode: 'native-direct', toolProtocol: 'prompt', uptimeSeconds: 90,
    runtime: { nodeVersion: 'v22.0.0', platform: 'darwin', arch: 'arm64' },
    accountSummary: { total: 2, enabled: 2, routable: 2, byTier: { pro: 2 } },
    prefixCache: { enabled: true, hits: 3, accounts: [{ accountId: 'acct_private', entries: 1 }] },
    settings: { outboundUserAgent: 'Internal/2.0 (PRIVATE_CANARY)', effectiveOutboundUserAgent: 'Internal/2.0 (PRIVATE_CANARY)' },
    metrics: { requests: 10, errors: 1, p50Ms: 500, p95Ms: 1200 },
    email: 'secret@example.com', token: 'gsk_secret', note: 'ya29.abc 1//ref GOCSPX-xyz',
  }, '2026-12-23T01:05:00Z');
  assert.match(md, /### Gateway Diagnostics \(Redacted\)/);
  assert.match(md, /Node `v22\.0\.0`/);
  assert.doesNotMatch(md, /secret@example\.com|gsk_secret|acct_private|PRIVATE_CANARY|ya29\.|1\/\/|GOCSPX-/);

  // expireSession clears diagnosticsAt, sessionQuery, and request filters
  f.S.diagnosticsAt = '2026-12-23T01:05:00Z';
  f.S.sessionQuery = 'sess_1';
  f.S.filters.query = 'Alpha'; f.S.filters.endpoint = '/mcp'; f.S.filters.sort = 'slowest';
  f.expireSession();
  assert.equal(f.S.diagnosticsAt, null);
  assert.equal(f.S.sessionQuery, '');
  assert.equal(f.S.filters.query, '');
  assert.equal(f.S.filters.endpoint, '');
  assert.equal(f.S.filters.sort, 'newest');

  const singleMd = f.formatSingleRequestBugReport(
    { id: 'req_private', accountId: 'acc_alpha', path: '/v1/responses', model: 'gemini-neon', status: 502, errorCode: 'MODEL_DOWNGRADE_REJECTED', durationMs: 850 },
    { nativeEvidence: { observedMode: 6, downgradeReason: 6, rawUrl: 'https://private.invalid/x' } },
  );
  assert.match(singleMd, /### Single Request Diagnostics \(Redacted\)/);
  assert.doesNotMatch(singleMd, /req_private|acc_alpha|private\.invalid/);

  // Quota reset countdown formatting
  const now = Date.parse('2026-12-23T00:00:00Z');
  f.S.lang = 'en';
  assert.match(f.formatResetCountdown('2026-12-23T02:15:00Z', now), /^in /);
  assert.equal(f.formatResetCountdown('2026-12-23T00:00:30Z', now), 'resetting soon');
  assert.equal(f.formatResetCountdown('2026-12-22T23:59:00Z', now), 'reset time passed');
  f.S.lang = 'zh-HK';
  assert.equal(f.formatResetCountdown('2026-12-23T00:00:30Z', now), '即將重置');
  assert.equal(f.formatResetCountdown('2026-12-22T23:59:00Z', now), '已過重置時間');
});
