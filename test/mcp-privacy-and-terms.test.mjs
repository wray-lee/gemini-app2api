import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createMcpAuthManager, writeStoredCredential } from '../extensions/mcp/auth.js';
import { createMcpFeatureSettingsStore } from '../extensions/mcp/settings.js';
import {
  createIsolatedHandlers,
  createTempDir,
  initAppServer,
  isolatedEnvFor,
  makeTurnResponse,
} from './helpers/mcp-extension-helpers.mjs';

test('MCP/CLI surfaces sanitized nativeEvidence.upstreamMessage on NATIVE_PRECONDITION_REQUIRED with --accept-terms guidance', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-precond-');
  const handlers = createIsolatedHandlers(t, tmpDir, {
    authManager: {
      getValidCredential: async () => ({ access: 'tok-mcp-precond', accountEpoch: 1 }),
    },
    loginCommand: 'npx gemini-app-cli login',
    openTurn: () => makeTurnResponse({
      httpStatus: 200,
      grpcStatus: 9,
      grpcMessage: 'BardStatusException: TOS_NOT_ACCEPTED for bob@example.com\nBearer ya29.secret456',
    }),
  });

  const out = await handlers.callTool('ask_gemini', { prompt: 'Reply only with OK.', model: 'gemini-helium' });
  assert.equal(out.isError, true);
  const msg = out.content[0].text;
  assert.match(msg, /NATIVE_PRECONDITION_REQUIRED/);
  assert.match(msg, /upstream: BardStatusException: TOS_NOT_ACCEPTED for \[email redacted\] \[credential redacted\]/);
  assert.match(msg, /npx gemini-app-cli login --accept-terms/);
  assert.doesNotMatch(msg, /bob@example\.com|ya29\.secret456/);
});

test('MCP App post-login accept_terms requires explicit UI confirmation, persists receipt across refresh, and Plus excludes Neon/Carbon', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-terms-plus-');
  const env = isolatedEnvFor(tmpDir);
  const authPath = path.join(tmpDir, 'auth.json');

  writeStoredCredential(authPath, {
    refresh: 'ref-plus-tos',
    access: 'tok-plus-initial',
    expires: Date.now() + 600_000,
    subscriptionTier: 'plus',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'plus.tos@example.com',
  });

  let termsCalls = 0;
  const auth = createMcpAuthManager({
    authPath,
    env,
    refreshNativeCredential: async () => ({ accessToken: 'tok-plus-refreshed', expiresInSeconds: 3600 }),
    acceptGoogleMainTerms: async (token) => {
      termsCalls += 1;
      assert.equal(token, 'tok-plus-initial');
      return { status: 'accepted', version: 9, legacyVersion: 9, acceptedAt: '2026-12-14T00:00:00.000Z' };
    },
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-plus') }),
    decodeSubscription: () => ({ tier: 'plus' }),
  });
  t.after(() => auth.dispose());

  const handlers = createIsolatedHandlers(t, tmpDir, {
    authManager: auth,
    env,
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock-usage') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-plus') }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'plus' }),
  });
  const { callUi } = await initAppServer(handlers);

  // 1. Confirmed Plus tier excludes gemini-neon and gemini-carbon; termsAccepted starts false
  const st0 = await handlers.callTool('gemini_account', { action: 'status' });
  assert.equal(st0.structuredContent.subscriptionTier, 'plus');
  assert.equal(st0.structuredContent.tierConfirmed, true);
  assert.equal(st0.structuredContent.termsAccepted, false);
  assert.deepEqual(st0.structuredContent.eligibleModels, ['gemini-helium', 'gemini-auto']);
  assert.equal(st0.structuredContent.eligibleModels.includes('gemini-neon'), false);
  assert.equal(st0.structuredContent.eligibleModels.includes('gemini-carbon'), false);

  // 2. Model-visible gemini_account refuses accept_terms; UI action refuses without confirmed: true or expected_account_epoch
  const modelRejected = await handlers.callTool('gemini_account', { action: 'accept_terms' });
  assert.equal(modelRejected.isError, true);
  const unconfirmedUi = await callUi(2, { action: 'accept_terms', confirmed: false, expected_account_epoch: st0.structuredContent.accountEpoch });
  assert.equal(unconfirmedUi.result.isError, true);
  assert.match(unconfirmedUi.result.content[0].text, /INVALID_TOS_CONSENT/);
  const missingEpochUi = await callUi(201, { action: 'accept_terms', confirmed: true });
  assert.equal(missingEpochUi.result.isError, true);
  assert.match(missingEpochUi.result.content[0].text, /INVALID_TOS_CONSENT/);
  const staleEpochUi = await callUi(202, { action: 'accept_terms', confirmed: true, expected_account_epoch: st0.structuredContent.accountEpoch + 99 });
  assert.equal(staleEpochUi.result.isError, true);
  assert.match(staleEpochUi.result.content[0].text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(staleEpochUi.result.structuredContent.accountEmail, 'plus.tos@example.com');
  assert.equal(termsCalls, 0);

  // 3. Confirmed UI accept_terms with matching expected_account_epoch submits ToS RPC, persists receipt, and survives token refresh
  const acceptedRes = await callUi(3, { action: 'accept_terms', confirmed: true, expected_account_epoch: st0.structuredContent.accountEpoch });
  assert.equal(acceptedRes.result.isError, undefined, acceptedRes.result.content?.[0]?.text);
  assert.equal(termsCalls, 1);
  assert.equal(acceptedRes.result.structuredContent.termsAccepted, true);
  assert.equal(acceptedRes.result.structuredContent.termsVersion, 9);
  const diskAfterAccept = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  assert.equal(diskAfterAccept.termsVersion, 9);
  assert.equal(diskAfterAccept.termsAcceptedAt, '2026-12-14T00:00:00.000Z');

  await auth.getValidCredential({ forceRefresh: true });
  const diskAfterRefresh = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  assert.equal(diskAfterRefresh.termsVersion, 9);
  assert.equal(diskAfterRefresh.termsAcceptedAt, '2026-12-14T00:00:00.000Z');
  assert.equal(auth.status().termsAccepted, true);

  // 4. Mid-RPC account switch during accept_terms must reject with OAUTH_ACCOUNT_CHANGED and never mark Account B accepted
  let resolveTermsRpc;
  let midSwitchCalls = 0;
  const authRace = createMcpAuthManager({
    authPath,
    env,
    acceptGoogleMainTerms: () => new Promise((resolve) => {
      midSwitchCalls += 1;
      resolveTermsRpc = resolve;
    }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  t.after(() => authRace.dispose());
  const raceHandlers = createIsolatedHandlers(t, tmpDir, {
    authManager: authRace,
    env,
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  const { callUi: callRaceUi } = await initAppServer(raceHandlers);
  const epochBeforeSwitch = authRace.status().accountEpoch;
  const inflightAccept = callRaceUi(10, { action: 'accept_terms', confirmed: true, expected_account_epoch: epochBeforeSwitch });
  while (!resolveTermsRpc) await new Promise((r) => setImmediate(r));
  writeStoredCredential(authPath, {
    refresh: 'ref-account-b',
    access: 'tok-account-b',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'account.b@example.com',
  });
  resolveTermsRpc({ status: 'accepted', version: 10, legacyVersion: 10, acceptedAt: '2026-12-14T01:00:00.000Z' });
  const raceRes = await inflightAccept;
  assert.equal(midSwitchCalls, 1);
  assert.equal(raceRes.result.isError, true);
  assert.match(raceRes.result.content[0].text, /OAUTH_ACCOUNT_CHANGED/);
  assert.equal(raceRes.result.structuredContent.accountEmail, 'account.b@example.com');
  assert.equal(raceRes.result.structuredContent.termsAccepted, false);
  assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).termsAcceptedAt, undefined);

  // 5. Mid-call account switch while email backfill is pending must NOT mix Account A quota with Account B email
  writeStoredCredential(authPath, {
    refresh: 'ref-quota-a',
    access: 'tok-quota-a',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
  });
  let resolveBackfill;
  const quotaRaceAuth = createMcpAuthManager({
    authPath,
    env,
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: () => new Promise((resolve) => {
      resolveBackfill = resolve;
    }),
  });
  t.after(() => quotaRaceAuth.dispose());
  const quotaRaceHandlers = createIsolatedHandlers(t, tmpDir, {
    authManager: quotaRaceAuth,
    env,
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('mock-a') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock-a') }),
    decodeUsageInfo: () => ({ usageRows: [{ label: 'Account A Window', providerPercent: 25, percentMeaning: 'used' }] }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });

  const quotaPromise = quotaRaceHandlers.callTool('gemini_quota', {});
  while (!resolveBackfill) await new Promise((r) => setImmediate(r));
  writeStoredCredential(authPath, {
    refresh: 'ref-quota-b',
    access: 'tok-quota-b',
    expires: Date.now() + 600_000,
    subscriptionTier: 'plus',
    subscriptionRpc: 'GetUserStatus',
    accountEmail: 'account.b@example.com',
  });
  resolveBackfill({ email: 'account.a@example.com', subject: 'sub_a' });
  const quotaRaceRes = await quotaPromise;
  assert.equal(quotaRaceRes.isError, true);
  assert.match(quotaRaceRes.content[0].text, /OAUTH_ACCOUNT_CHANGED/);
  assert.doesNotMatch(quotaRaceRes.content[0].text, /Account A Window/);

  // 6. acceptTermsNow retry failure after TOS_AUTH_REJECTED normalizes error via termsFailureCode
  writeStoredCredential(authPath, {
    refresh: 'ref-retry-tos',
    access: 'tok-retry-1',
    expires: Date.now() + 600_000,
    subscriptionTier: 'pro',
    subscriptionRpc: 'GetUserStatus',
  });
  let retryAttempt = 0;
  const retryErrAuth = createMcpAuthManager({
    authPath,
    env,
    refreshNativeCredential: async () => ({ accessToken: 'tok-retry-2', expiresInSeconds: 3600 }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('mock') }),
    decodeSubscription: () => ({ tier: 'pro' }),
    acceptGoogleMainTerms: async () => {
      retryAttempt += 1;
      if (retryAttempt === 1) throw Object.assign(new Error('expired'), { code: 'TOS_AUTH_REJECTED' });
      throw Object.assign(new Error('raw secret details Bearer ya29.nope'), { code: 'UNMAPPED_INTERNAL_ERR' });
    },
  });
  t.after(() => retryErrAuth.dispose());
  await assert.rejects(
    () => retryErrAuth.acceptTermsNow({ expectedAccountEpoch: retryErrAuth.status().accountEpoch }),
    (err) => err?.code === 'TOS_COMPLETION_FAILED' && !String(err.message).includes('ya29.nope'),
  );
  assert.equal(retryAttempt, 2);
});

test('MCP Gemini History Direct-OAuth flow: check/throttle, OFF warning, confirmed set_history, epoch/route guards, no model-visible leakage', async (t) => {
  const tmpDir = createTempDir(t, 'mcp-history-');
  const settingsPath = path.join(tmpDir, 'settings.json');
  const featureSettings = createMcpFeatureSettingsStore({ settingsPath, profile: 'antigravity' });

  let epoch = 4;
  let signedIn = true;
  let credentialCalls = 0;
  let fakeNow = Date.parse('2026-12-13T20:00:00Z');
  const advance = (ms) => { fakeNow += ms; };
  const google = {
    checked: 0,
    fetchTimeouts: [],
    current: true,
    pendingError: null,
    writes: [],
    ignoreWrite: false,
  };

  const authManager = {
    status: () => ({
      signedIn,
      accountEpoch: epoch,
      accountEmail: 'history-test@example.com',
      subscriptionTier: 'pro',
      subscriptionRpc: 'GetUserStatus',
      termsAccepted: true,
    }),
    getValidCredential: async ({ expectedAccountEpoch } = {}) => {
      credentialCalls++;
      if (expectedAccountEpoch !== undefined && expectedAccountEpoch !== epoch) {
        throw Object.assign(new Error('Google Gemini account changed before retry; aborting to prevent cross-account replay.'), { code: 'OAUTH_ACCOUNT_CHANGED' });
      }
      return { access: 'tok-history', accountEpoch: epoch };
    },
    ensureAccountEmail: async () => null,
    recordVerifiedSubscription: () => true,
  };

  let memoryCurrent = true;
  let memoryChecked = 0;
  const memoryWrites = [];
  let watermarkCurrent = null;
  let watermarkChecked = 0;
  let watermarkIgnoreWrite = false;
  const watermarkWrites = [];
  const handlers = createIsolatedHandlers(t, tmpDir, {
    authManager,
    featureSettings,
    now: () => fakeNow,
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.from('usage') }),
    fetchGoogleSubscription: async () => ({ payload: Buffer.from('sub') }),
    decodeUsageInfo: () => ({ usageRows: [] }),
    decodeSubscription: () => ({ tier: 'pro' }),
    fetchGoogleHistory: async (accessToken, options) => {
      assert.equal(accessToken, 'tok-history');
      google.checked++;
      google.fetchTimeouts.push(options?.timeoutMs);
      if (google.pendingError) {
        const err = google.pendingError;
        google.pendingError = null;
        throw err;
      }
      return google.current;
    },
    updateGoogleHistory: async (accessToken, enabled) => {
      assert.equal(accessToken, 'tok-history');
      google.writes.push(enabled);
      if (!google.ignoreWrite) google.current = enabled;
    },
    fetchGoogleMemory: async (accessToken) => {
      assert.equal(accessToken, 'tok-history');
      memoryChecked++;
      return memoryCurrent;
    },
    updateGoogleMemory: async (accessToken, enabled) => {
      assert.equal(accessToken, 'tok-history');
      memoryWrites.push(enabled);
      memoryCurrent = enabled;
    },
    fetchGoogleWatermark: async (accessToken) => {
      assert.equal(accessToken, 'tok-history');
      watermarkChecked++;
      return watermarkCurrent;
    },
    updateGoogleWatermark: async (accessToken, enabled) => {
      assert.equal(accessToken, 'tok-history');
      watermarkWrites.push(enabled);
      if (!watermarkIgnoreWrite) watermarkCurrent = enabled;
    },
  });

  const ui = { clientSupportsMcpApps: true };
  const uiCall = (args) => handlers.callTool('gemini_account_ui_action', args, ui);
  const freshCheck = async () => {
    advance(31_000);
    const res = await uiCall({ action: 'check_history' });
    assert.equal(res.isError, undefined, res.content?.[0]?.text);
    return res;
  };

  // 1. Model-visible surfaces never expose, query, or mention Gemini History / the reminder.
  const statusRes = await handlers.callTool('gemini_account', { action: 'status' });
  assert.equal(statusRes.isError, undefined);
  assert.equal(Object.hasOwn(statusRes.structuredContent, 'history'), false, 'gemini_account must stay history-free');
  assert.equal(google.checked, 0, 'status must never query Google Gemini History');
  const modelVisible = JSON.stringify([statusRes, await handlers.callTool('gemini_quota', {}), handlers.getTools()]);
  assert.doesNotMatch(modelVisible, /dedicated Google account/i, 'reminder must not leak into model text/JSON');
  assert.doesNotMatch(modelVisible, /myactivity\.google\.com/);

  // 2. Write action `set_history` is never on model-callable tools, and both check_history & set_history require MCP App UI + strict validation.
  const modelWriteAttempt = await handlers.callTool('gemini_account', { action: 'set_history', confirmed: true, enabled: false, expected_account_epoch: 4 });
  assert.equal(modelWriteAttempt.isError, true);
  assert.match(modelWriteAttempt.content[0].text, /Invalid gemini_account action/);
  const nonAppUiWrite = await handlers.callTool('gemini_account_ui_action', { action: 'set_history', enabled: false, confirmed: true, expected_account_epoch: 4 });
  assert.equal(nonAppUiWrite.isError, true);
  assert.match(nonAppUiWrite.content[0].text, /interactive MCP App UI/);
  const uiWriteMissingEnabled = await uiCall({ action: 'set_history', confirmed: true, expected_account_epoch: 4 });
  assert.equal(uiWriteMissingEnabled.isError, true);
  assert.match(uiWriteMissingEnabled.content[0].text, /INVALID_HISTORY_SETTING/);
  const nonAppUiCheck = await handlers.callTool('gemini_account_ui_action', { action: 'check_history' });
  assert.equal(nonAppUiCheck.isError, true);
  assert.match(nonAppUiCheck.content[0].text, /interactive MCP App UI/);
  assert.equal(google.checked, 0);
  assert.deepEqual(google.writes, []);

  // 3. Explicit check reports ON/OFF/Unknown, warns when OFF, and is throttled (30s).
  const checkOn = await uiCall({ action: 'check_history' });
  assert.equal(checkOn.isError, undefined);
  assert.equal(checkOn.structuredContent.history.checked, true);
  assert.equal(checkOn.structuredContent.history.enabled, true);
  assert.equal(checkOn.structuredContent.history.checkedAt, new Date(fakeNow).toISOString());
  assert.equal(checkOn.structuredContent.noticeKind, 'ok');
  assert.equal(google.checked, 1);

  const throttled = await uiCall({ action: 'check_history' });
  assert.equal(throttled.isError, undefined);
  assert.equal(google.checked, 1, 'repeat check inside 30s must not hit Google again');
  assert.match(throttled.structuredContent.notice, /30 seconds/);
  assert.equal(throttled.structuredContent.history.enabled, true, 'cached status is kept while throttled');

  const polled = await uiCall({ action: 'poll' });
  assert.equal(polled.isError, undefined);
  assert.equal(polled.structuredContent.history.enabled, true);
  assert.equal(google.checked, 1, 'poll must never trigger a Google History query');

  // 4. History OFF triggers warning noticeKind and clear Auto-downgrade warning text.
  google.current = false;
  const checkOff = await freshCheck();
  assert.equal(checkOff.structuredContent.history.checked, true);
  assert.equal(checkOff.structuredContent.history.enabled, false);
  assert.equal(checkOff.structuredContent.noticeKind, 'err');
  assert.match(checkOff.content[0].text, /forces Auto model selection/);

  // 5. Cross-epoch snapshot is dropped without any Google query.
  epoch = 5;
  const otherAccount = await uiCall({ action: 'poll' });
  assert.deepEqual(otherAccount.structuredContent.history, { checked: false, enabled: null, checkedAt: null });

  // 6. Unknown upstream preference is surfaced as null (not "off") on a fresh check.
  epoch = 6;
  google.current = null;
  const unknownRes = await freshCheck();
  assert.equal(unknownRes.structuredContent.history.checked, true);
  assert.equal(unknownRes.structuredContent.history.enabled, null);
  assert.match(unknownRes.content[0].text, /unknown/i);

  // 7. Every Google history RPC stays inside the shared 15s per-call transport cap.
  assert.ok(google.fetchTimeouts.length > 0);
  for (const ms of google.fetchTimeouts) {
    assert.equal(Number.isInteger(ms), true, `history RPC timeoutMs must be an integer, got ${ms}`);
    assert.ok(ms >= 1 && ms <= 15000, `history RPC timeoutMs ${ms} exceeds the 15s native-unary cap`);
  }

  // 8. Gateway mode: no private Google account access at all, only admin guidance.
  const checkedBeforeGateway = google.checked;
  const credentialsBeforeGateway = credentialCalls;
  featureSettings.setConnectionMode('gateway');
  const gwCheck = await uiCall({ action: 'check_history' });
  assert.equal(gwCheck.isError, true);
  assert.match(gwCheck.content[0].text, /GATEWAY_MODE_ACTIVE/);
  assert.match(gwCheck.content[0].text, /Admin Panel/);
  assert.equal(google.checked, checkedBeforeGateway, 'Gateway mode must not query a private Google account');
  assert.equal(credentialCalls, credentialsBeforeGateway, 'Gateway mode must not even load Direct OAuth credentials');
  assert.equal(gwCheck.structuredContent.history.checked, false);

  // 9. Signed-out Direct mode refuses history actions without touching Google.
  featureSettings.setConnectionMode('direct');
  signedIn = false;
  const signedOutCheck = await uiCall({ action: 'check_history' });
  assert.equal(signedOutCheck.isError, true);
  assert.match(signedOutCheck.content[0].text, /MCP_AUTH_REQUIRED/);
  assert.equal(google.checked, checkedBeforeGateway);

  // 10. check_privacy checks both History and Memory together; set_memory writes field 78 with confirmation & read-back.
  signedIn = true;
  epoch = 8;
  google.current = true;
  memoryCurrent = true;
  advance(31_000);
  const privRes = await uiCall({ action: 'check_privacy' });
  assert.equal(privRes.isError, undefined);
  assert.equal(privRes.structuredContent.history.enabled, true);
  assert.equal(privRes.structuredContent.memory.enabled, true);
  assert.equal(privRes.structuredContent.notice, undefined, 'silent check_privacy must not pop a top banner');
  const srvId = privRes.structuredContent.serverInstanceId;

  const badMemNoConfirm = await uiCall({ action: 'set_memory', enabled: false, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(badMemNoConfirm.isError, true);
  assert.match(badMemNoConfirm.content[0].text, /INVALID_MEMORY_CONFIRMATION/);

  const badMemTurnOn = await uiCall({ action: 'set_memory', enabled: true, confirmed: true, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(badMemTurnOn.isError, true);
  assert.match(badMemTurnOn.content[0].text, /INVALID_MEMORY_SETTING/);

  const badMemNoServerId = await uiCall({ action: 'set_memory', enabled: false, confirmed: true, expected_account_epoch: 8 });
  assert.equal(badMemNoServerId.isError, true);
  assert.match(badMemNoServerId.content[0].text, /INVALID_MEMORY_CONFIRMATION/);

  const memOff = await uiCall({ action: 'set_memory', enabled: false, confirmed: true, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(memOff.isError, undefined, memOff.content?.[0]?.text);
  assert.equal(memOff.structuredContent.memory.enabled, false);
  assert.deepEqual(memoryWrites, [false]);
  assert.equal(memoryChecked, 2);

  // 11. set_history supports confirmed ON & OFF with epoch/serverInstanceId guards and read-back verification.
  const badHistNoConfirm = await uiCall({ action: 'set_history', enabled: false, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(badHistNoConfirm.isError, true);
  assert.match(badHistNoConfirm.content[0].text, /INVALID_HISTORY_CONFIRMATION/);

  const badHistWrongEpoch = await uiCall({ action: 'set_history', enabled: false, confirmed: true, expected_account_epoch: 7, expected_server_instance_id: srvId });
  assert.equal(badHistWrongEpoch.isError, true);
  assert.match(badHistWrongEpoch.content[0].text, /OAUTH_ACCOUNT_CHANGED/);

  const badHistWrongSrv = await uiCall({ action: 'set_history', enabled: false, confirmed: true, expected_account_epoch: 8, expected_server_instance_id: 'wrong-srv' });
  assert.equal(badHistWrongSrv.isError, true);
  assert.match(badHistWrongSrv.content[0].text, /OAUTH_ACCOUNT_CHANGED/);
  assert.deepEqual(google.writes, []);

  const histOff = await uiCall({ action: 'set_history', enabled: false, confirmed: true, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(histOff.isError, undefined, histOff.content?.[0]?.text);
  assert.equal(histOff.structuredContent.history.enabled, false);
  assert.deepEqual(google.writes, [false]);

  const histOn = await uiCall({ action: 'set_history', enabled: true, confirmed: true, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(histOn.isError, undefined, histOn.content?.[0]?.text);
  assert.equal(histOn.structuredContent.history.enabled, true);
  assert.deepEqual(google.writes, [false, true]);

  google.ignoreWrite = true;
  const histMismatch = await uiCall({ action: 'set_history', enabled: false, confirmed: true, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(histMismatch.isError, true);
  assert.match(histMismatch.content[0].text, /HISTORY_UPDATE_UNCONFIRMED/);
  google.ignoreWrite = false;

  const statusAfterMem = await handlers.callTool('gemini_account', { action: 'status' });
  assert.equal(Object.hasOwn(statusAfterMem.structuredContent, 'memory'), false);
  assert.equal(Object.hasOwn(statusAfterMem.structuredContent, 'watermark'), false);

  // 12. check_privacy reads watermark (null = unset) and set_watermark enforces confirmation, CAS, and read-back.
  assert.equal(privRes.structuredContent.watermark.checked, true);
  assert.equal(privRes.structuredContent.watermark.enabled, null);
  assert.equal(watermarkChecked, 1);

  const badWmNoConfirm = await uiCall({ action: 'set_watermark', enabled: false, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(badWmNoConfirm.isError, true);
  assert.match(badWmNoConfirm.content[0].text, /INVALID_WATERMARK_CONFIRMATION/);

  const badWmWrongEpoch = await uiCall({ action: 'set_watermark', enabled: false, confirmed: true, expected_account_epoch: 7, expected_server_instance_id: srvId });
  assert.equal(badWmWrongEpoch.isError, true);
  assert.match(badWmWrongEpoch.content[0].text, /OAUTH_ACCOUNT_CHANGED/);

  const wmOff = await uiCall({ action: 'set_watermark', enabled: false, confirmed: true, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(wmOff.isError, undefined, wmOff.content?.[0]?.text);
  assert.equal(wmOff.structuredContent.watermark.enabled, false);
  assert.deepEqual(watermarkWrites, [false]);

  const wmOn = await uiCall({ action: 'set_watermark', enabled: true, confirmed: true, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(wmOn.isError, undefined, wmOn.content?.[0]?.text);
  assert.equal(wmOn.structuredContent.watermark.enabled, true);
  assert.deepEqual(watermarkWrites, [false, true]);

  watermarkIgnoreWrite = true;
  const wmMismatch = await uiCall({ action: 'set_watermark', enabled: false, confirmed: true, expected_account_epoch: 8, expected_server_instance_id: srvId });
  assert.equal(wmMismatch.isError, true);
  assert.match(wmMismatch.content[0].text, /WATERMARK_UPDATE_UNCONFIRMED/);
  watermarkIgnoreWrite = false;
});
