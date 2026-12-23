import { fetchGoogleUsageInfo as defaultFetchGoogleUsageInfo } from '../../src/gateway/quota-transport.mjs';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.mjs';
import { decodeUsageInfo as defaultDecodeUsageInfo } from '../../src/gateway/quota.mjs';
import { decodeSubscription as defaultDecodeSubscription } from '../../src/gateway/subscription.mjs';
import { formatQuotaDisplay, SUBSCRIPTION_LABELS } from '../pi/provider.js';
import {
  CONNECTION_MODE_DIRECT,
  CONNECTION_MODE_GATEWAY,
  DEFAULT_WORKER_MODEL_AUTO,
} from './settings.js';
import {
  ALLOWED_DIRECT_MODELS,
  autoResolvedModelForTier,
  eligibleModelsForTier,
  formatFriendlyMcpError,
  toStructuredQuotaRows,
} from './tools-definitions.js';

export function createAccountToolHandlers({
  authManager,
  settingsStore,
  serverInstanceId,
  loginCommand = 'npx mcp-gemini-app login',
  fetchGoogleUsageInfo,
  fetchGoogleSubscription,
  decodeUsageInfo = defaultDecodeUsageInfo,
  decodeSubscription = defaultDecodeSubscription,
  gatewayConfigFingerprint,
  getLastGatewayProbe,
  resolveGatewayAutoModel,
  resolveRequestRoute,
  assertRouteUnchanged,
  assertDirectAccountActionAllowed,
  probeActiveGateway,
}) {
  const usageFetch = fetchGoogleUsageInfo || defaultFetchGoogleUsageInfo;
  const subFetch = fetchGoogleSubscription || (fetchGoogleUsageInfo ? null : defaultFetchGoogleSubscription);
  let accountStateSeq = 0;

  async function fetchLiveQuotaSnapshot({ signal, timeoutMs: reqTimeoutMs } = {}) {
    const quotaTimeoutMs = reqTimeoutMs ?? 10_000;
    const cred = await authManager.getValidCredential({ signal });
    const fetchSubOnly = async (accessToken) => {
      if (!subFetch) return { subscriptionInfo: null, subAuthRejected: false };
      try {
        const res = await subFetch(accessToken, { signal, timeoutMs: quotaTimeoutMs });
        if (res?.payload) {
          try {
            return { subscriptionInfo: decodeSubscription(res.payload), subAuthRejected: false };
          } catch {}
        }
        return { subscriptionInfo: null, subAuthRejected: false };
      } catch (err) {
        if (signal?.aborted) throw err;
        return { subscriptionInfo: null, subAuthRejected: err?.code === 'SUBSCRIPTION_AUTH_REJECTED' };
      }
    };
    const fetchOnce = async (accessToken) => {
      const [usageResult, subOutcome] = await Promise.all([
        usageFetch(accessToken, { signal, timeoutMs: quotaTimeoutMs }).then(
          (value) => ({ ok: true, value }),
          (error) => ({ ok: false, error }),
        ),
        fetchSubOnly(accessToken),
      ]);
      if (!usageResult.ok) throw usageResult.error;
      const usageInfo = decodeUsageInfo(usageResult.value.payload);
      return { usageInfo, subscriptionInfo: subOutcome.subscriptionInfo, subAuthRejected: subOutcome.subAuthRejected };
    };
    const isRetryableQuotaAuthError = (err) => {
      if (err?.code !== 'QUOTA_AUTH_REJECTED') return false;
      const ev = err?.quotaEvidence;
      if (ev && (ev.httpStatus !== null || ev.grpcStatus !== null)) {
        return ev.httpStatus === 401 || ev.grpcStatus === 16;
      }
      return err?.status !== 403;
    };
    let quota;
    let refreshedOnce = false;
    try {
      quota = await fetchOnce(cred.access);
    } catch (err) {
      if (isRetryableQuotaAuthError(err) && !signal?.aborted) {
        refreshedOnce = true;
        const refreshed = await authManager.getValidCredential({
          signal,
          forceRefresh: true,
          expectedAccountEpoch: cred.accountEpoch,
        });
        quota = await fetchOnce(refreshed.access);
      } else {
        throw err;
      }
    }
    if (quota.subAuthRejected && !refreshedOnce && !signal?.aborted) {
      const refreshed = await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });
      const retrySub = await fetchSubOnly(refreshed.access);
      quota = { ...quota, subscriptionInfo: retrySub.subscriptionInfo };
    }
    const liveTier = quota.subscriptionInfo?.tier;
    if (typeof liveTier === 'string' && liveTier && liveTier !== 'unknown') {
      authManager.recordVerifiedSubscription?.(liveTier, { expectedAccountEpoch: cred.accountEpoch });
    }
    return { ...quota, accountEpoch: cred.accountEpoch };
  }

  function buildAccountStructuredState({
    quota = null,
    quotaError = null,
    quotaErrorEpoch = undefined,
    gatewayProbe = undefined,
    gatewayError = null,
    notice = null,
    noticeKind = 'info',
    errorMessage = null,
    includeLoginUrl = false,
    settingsState: explicitSettingsState = null,
  } = {}) {
    const st = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl }) : { signedIn: false };
    const settingsState = explicitSettingsState || settingsStore.readState();
    const featuresSnap = settingsStore.snapshotForUi();
    const connectionMode = settingsState.corrupt ? CONNECTION_MODE_DIRECT : settingsState.connectionMode;
    const activeGwFingerprint = gatewayConfigFingerprint(settingsState.gateway);
    const candidateProbe = gatewayProbe !== undefined ? gatewayProbe : getLastGatewayProbe();
    const matchedGatewayProbe = Boolean(
      candidateProbe &&
      activeGwFingerprint &&
      candidateProbe.fingerprint === activeGwFingerprint,
    )
      ? candidateProbe
      : null;
    const gatewayStatus = {
      configured: Boolean(settingsState.gateway?.url),
      url: settingsState.gateway?.url || null,
      hasApiKey: Boolean(settingsState.gateway?.apiKey),
      apiKeyMask: featuresSnap.gateway?.apiKeyMask || null,
      defaultModel: settingsState.gateway?.defaultModel || DEFAULT_WORKER_MODEL_AUTO,
      autoResolvedModel: matchedGatewayProbe?.ok
        ? resolveGatewayAutoModel(matchedGatewayProbe, 'gemini-neon')
        : null,
      connected: Boolean(matchedGatewayProbe?.ok),
      models: matchedGatewayProbe?.ok && Array.isArray(matchedGatewayProbe.models) ? matchedGatewayProbe.models : [],
      routableModels: matchedGatewayProbe?.ok && Array.isArray(matchedGatewayProbe.routableModels)
        ? matchedGatewayProbe.routableModels
        : null,
      mcpAvailable: matchedGatewayProbe?.ok ? Boolean(matchedGatewayProbe.mcpAvailable) : null,
      mcpNote: matchedGatewayProbe?.ok ? (matchedGatewayProbe.mcpNote || null) : null,
      quotaParsed: matchedGatewayProbe?.ok ? (matchedGatewayProbe.quotaParsed || null) : null,
      quotaUpdatedAt: matchedGatewayProbe?.ok ? (matchedGatewayProbe.checkedAt || null) : null,
      error: gatewayError || (matchedGatewayProbe && !matchedGatewayProbe.ok ? (matchedGatewayProbe.error || null) : null),
    };
    const suppressDirectIdentity = connectionMode === CONNECTION_MODE_GATEWAY || settingsState.corrupt;
    if (suppressDirectIdentity) {
      return {
        stateSeq: ++accountStateSeq,
        serverInstanceId,
        connectionMode,
        directAccountPreserved: Boolean(st.signedIn),
        gateway: gatewayStatus,
        signedIn: false,
        readOnlyExternal: false,
        accountEpoch: 0,
        accountEmail: null,
        termsAccepted: false,
        termsVersion: null,
        termsAcceptedAt: null,
        subscriptionTier: 'unknown',
        tierLabel: 'Unknown',
        tierConfirmed: false,
        availableModels: [...ALLOWED_DIRECT_MODELS],
        eligibleModels: [],
        autoResolvedModel: null,
        quotaIncluded: false,
        quotaRows: [],
        quotaError: null,
        quotaUpdatedAt: null,
        pendingLogin: null,
        lastLoginOutcome: null,
        features: featuresSnap,
        ...(notice ? { notice, noticeKind } : {}),
        ...(errorMessage ? { errorMessage } : {}),
      };
    }
    const quotaMatchesEpoch = Boolean(
      quota &&
      st.signedIn &&
      (st.accountEpoch === undefined || quota.accountEpoch === undefined || quota.accountEpoch === st.accountEpoch),
    );
    const matchedQuota = quotaMatchesEpoch ? quota : null;
    const quotaErrorMatchesEpoch = Boolean(
      quotaError &&
      st.signedIn &&
      (st.accountEpoch === undefined || quotaErrorEpoch === undefined || quotaErrorEpoch === st.accountEpoch),
    );
    const matchedQuotaError = quotaErrorMatchesEpoch ? quotaError : null;
    const quotaIncluded = Boolean(matchedQuota || matchedQuotaError);
    const tier = matchedQuota?.subscriptionInfo?.tier && matchedQuota.subscriptionInfo.tier !== 'unknown'
      ? matchedQuota.subscriptionInfo.tier
      : (st.subscriptionTier || 'unknown');
    const subRpc = matchedQuota?.subscriptionInfo?.tier && matchedQuota.subscriptionInfo.tier !== 'unknown'
      ? 'GetUserStatus'
      : (st.subscriptionRpc || null);
    const tierLabel = SUBSCRIPTION_LABELS[tier] || (tier === 'unknown' ? 'Unknown' : tier);
    const derivedError =
      errorMessage ||
      (!notice && !st.signedIn && !st.pendingLogin && st.lastLoginOutcome && (st.lastLoginOutcome.state === 'failed' || st.lastLoginOutcome.state === 'expired')
        ? st.lastLoginOutcome.errorMessage || 'Google OAuth sign-in did not complete.'
        : null);
    return {
      stateSeq: ++accountStateSeq,
      serverInstanceId,
      connectionMode,
      directAccountPreserved: Boolean(st.signedIn),
      gateway: gatewayStatus,
      signedIn: Boolean(st.signedIn),
      readOnlyExternal: Boolean(st.readOnlyExternal),
      accountEpoch: typeof st.accountEpoch === 'number' ? st.accountEpoch : 0,
      accountEmail: st.signedIn && typeof st.accountEmail === 'string' && st.accountEmail ? st.accountEmail : null,
      termsAccepted: Boolean(st.signedIn && st.termsAccepted),
      termsVersion: st.signedIn && typeof st.termsVersion === 'number' ? st.termsVersion : null,
      termsAcceptedAt: st.signedIn && typeof st.termsAcceptedAt === 'string' ? st.termsAcceptedAt : null,
      subscriptionTier: tier,
      tierLabel,
      tierConfirmed: subRpc === 'GetUserStatus' && tier !== 'unknown',
      availableModels: [...ALLOWED_DIRECT_MODELS],
      eligibleModels: st.signedIn ? eligibleModelsForTier(tier, subRpc) : [],
      autoResolvedModel: st.signedIn ? autoResolvedModelForTier(tier, subRpc) : null,
      quotaIncluded,
      quotaRows: matchedQuota ? toStructuredQuotaRows(matchedQuota.usageInfo) : [],
      quotaError: matchedQuotaError || null,
      quotaUpdatedAt: matchedQuota ? new Date().toISOString() : null,
      pendingLogin: st.pendingLogin || null,
      lastLoginOutcome: st.lastLoginOutcome || null,
      features: featuresSnap,
      ...(notice ? { notice, noticeKind } : {}),
      ...(derivedError ? { errorMessage: derivedError } : {}),
    };
  }

  async function handleGeminiQuota(_args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const route = resolveRequestRoute();
    if (route.mode === CONNECTION_MODE_GATEWAY) {
      const probe = await probeActiveGateway({ gw: route.gateway, signal, timeoutMs: reqTimeoutMs ?? 10_000 });
      assertRouteUnchanged(route);
      const structuredContent = buildAccountStructuredState({
        gatewayProbe: probe,
        includeLoginUrl: false,
      });
      const text = probe.quotaText
        ? `Gateway: ${probe.url}\n${probe.quotaText}`
        : `Gateway: ${probe.url}\nConnected (${probe.models.length} model(s) via /v1/models).\n${probe.mcpNote || 'Pool quota summary (/mcp) is unavailable on this gateway.'}`;
      return {
        content: [{ type: 'text', text }],
        structuredContent,
        _meta: {
          connectionMode: CONNECTION_MODE_GATEWAY,
          gatewayUrl: probe.url,
          mcpAvailable: probe.mcpAvailable,
          modelCount: probe.models.length,
        },
      };
    }
    const stBefore = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    const backfillEmail =
      stBefore.signedIn && !stBefore.accountEmail && typeof authManager.ensureAccountEmail === 'function'
        ? authManager.ensureAccountEmail({ signal }).catch(() => null)
        : Promise.resolve(null);
    const [quota] = await Promise.all([
      fetchLiveQuotaSnapshot({ signal, timeoutMs: reqTimeoutMs }),
      backfillEmail,
    ]);
    const tierLabel = SUBSCRIPTION_LABELS[quota.subscriptionInfo?.tier] || quota.subscriptionInfo?.tier || 'Unknown';
    const structuredContent = buildAccountStructuredState({ quota, includeLoginUrl: false });
    if (
      stBefore.signedIn &&
      quota.accountEpoch !== undefined &&
      (!structuredContent.signedIn || structuredContent.accountEpoch !== quota.accountEpoch)
    ) {
      throw Object.assign(new Error('Google Gemini account changed while fetching quota; please retry.'), {
        code: 'OAUTH_ACCOUNT_CHANGED',
      });
    }
    const quotaText = formatQuotaDisplay(quota.usageInfo, quota.subscriptionInfo);
    const text = structuredContent.accountEmail ? `Account: ${structuredContent.accountEmail}\n${quotaText}` : quotaText;
    return {
      content: [{ type: 'text', text }],
      structuredContent,
      _meta: {
        subscriptionTier: quota.subscriptionInfo?.tier || 'unknown',
        tierLabel,
        ...(structuredContent.accountEmail ? { accountEmail: structuredContent.accountEmail } : {}),
      },
    };
  }

  async function runAccountLogin({ acceptTerms = false } = {}) {
    assertDirectAccountActionAllowed('login');
    if (typeof authManager.beginLogin !== 'function') {
      throw Object.assign(new Error(`Interactive OAuth login is unavailable. Run \`${loginCommand}\` in your terminal.`), {
        code: 'OAUTH_LOGIN_FAILED',
      });
    }
    const flow = await authManager.beginLogin({ acceptTerms: acceptTerms === true });
    const afterState = settingsStore.readState();
    if (afterState.corrupt || afterState.connectionMode === CONNECTION_MODE_GATEWAY) {
      authManager.cancelLogin?.(flow?.flowId);
      assertDirectAccountActionAllowed('login');
    }
    const structuredContent = buildAccountStructuredState({
      notice: 'Google OAuth sign-in ready. Click "Open Google Sign-In" or "Copy Link" to continue in your browser.',
      noticeKind: 'info',
      includeLoginUrl: true,
      settingsState: afterState,
    });
    structuredContent.pendingLogin = flow;
    return {
      content: [
        {
          type: 'text',
          text: `Google Gemini OAuth Sign-In started.\nOpen this URL in your browser to sign in:\n${flow.authorizationUrl}\n\nFlow ID: ${flow.flowId}\n(For headless/SSH environments without a local browser, open the Gemini App UI panel to paste the redirect URL, or run \`${loginCommand} --remote\` in your terminal.)`,
        },
      ],
      structuredContent,
    };
  }

  async function handleGeminiAccount(args = {}, { signal } = {}) {
    const action = typeof args?.action === 'string' && args.action.trim() ? args.action.trim() : 'status';
    if (!['status', 'refresh_quota', 'login', 'cancel_login'].includes(action)) {
      throw Object.assign(new Error(`Invalid gemini_account action: ${action}`), { code: 'INVALID_ARGUMENTS' });
    }

    if (action === 'login') {
      // Model-visible login NEVER silently submits legal terms acceptance; terms opt-in is strictly UI/CLI only.
      return await runAccountLogin({ acceptTerms: false });
    }

    if (action === 'cancel_login') {
      const directState = assertDirectAccountActionAllowed('cancel_login');
      const flowId = typeof args?.flow_id === 'string' && args.flow_id.trim() ? args.flow_id.trim() : undefined;
      authManager.cancelLogin?.(flowId);
      const structuredContent = buildAccountStructuredState({
        notice: 'Pending Google sign-in cancelled.',
        noticeKind: 'info',
        settingsState: directState,
      });
      return {
        content: [{ type: 'text', text: 'Pending Google Gemini sign-in cancelled.' }],
        structuredContent,
      };
    }

    const settingsState = settingsStore.readState();
    if (settingsState.corrupt) {
      const code = settingsState.corruptKind === 'unsupported_version' ? 'SETTINGS_UNSUPPORTED_VERSION' : 'SETTINGS_CORRUPT';
      const msg = settingsState.errorMessage || 'Settings file is unreadable or corrupt; open the Gemini App panel to reset settings.';
      const structuredContent = buildAccountStructuredState({
        errorMessage: msg,
        includeLoginUrl: false,
        settingsState,
      });
      return {
        content: [{ type: 'text', text: `[${code}] ${msg}` }],
        structuredContent,
      };
    }

    if (settingsState.connectionMode === CONNECTION_MODE_GATEWAY) {
      const configured = Boolean(settingsState.gateway?.url);
      const route = configured ? resolveRequestRoute(settingsState) : null;
      const wantProbe = Boolean(route) && (action === 'refresh_quota' || args?.refresh_quota === true || Object.keys(args || {}).length === 0);
      let gatewayProbe;
      let gatewayError = null;
      if (wantProbe) {
        try {
          gatewayProbe = await probeActiveGateway({ gw: route.gateway, signal, timeoutMs: 10_000 });
        } catch (err) {
          if (signal?.aborted) throw err;
          gatewayProbe = undefined;
          gatewayError = formatFriendlyMcpError(err, loginCommand);
        }
        assertRouteUnchanged(route);
      }
      const afterGwState = settingsStore.readState();
      const structuredContent = buildAccountStructuredState({
        ...(gatewayProbe !== undefined ? { gatewayProbe } : {}),
        gatewayError,
        includeLoginUrl: false,
        settingsState: afterGwState,
      });
      const gw = structuredContent.gateway;
      const summaryText = !gw.configured
        ? 'Gateway connection mode is active, but no Gateway URL is configured yet. Open the Gemini App panel to enter your Gateway URL and API key.'
        : gw.connected
          ? gatewayProbe?.quotaText
            ? `Gateway: ${gw.url}\n${gatewayProbe.quotaText}`
            : `Connected to Gateway (${gw.url}) with ${gw.models.length} model(s).${gw.mcpNote ? `\nNote: ${gw.mcpNote}` : ''}`
          : gatewayError
            ? `Gateway (${gw.url}) connection error: ${gatewayError}`
            : `Gateway mode configured (${gw.url}). Refresh to verify connection and pool status.`;
      return {
        content: [{ type: 'text', text: summaryText }],
        structuredContent,
      };
    }

    const st = typeof authManager.status === 'function' ? authManager.status({ includeLoginUrl: false }) : { signedIn: false };
    const wantQuota = st.signedIn && (action === 'refresh_quota' || args?.refresh_quota === true || Object.keys(args || {}).length === 0);
    const backfillEmail =
      st.signedIn && !st.accountEmail && typeof authManager.ensureAccountEmail === 'function'
        ? authManager.ensureAccountEmail({ signal, force: action === 'refresh_quota' }).catch(() => null)
        : Promise.resolve(null);
    let quota = null;
    let quotaError = null;
    if (wantQuota) {
      const [quotaRes] = await Promise.all([
        fetchLiveQuotaSnapshot({ signal, timeoutMs: 10_000 }).then(
          (val) => ({ ok: true, val }),
          (err) => ({ ok: false, err }),
        ),
        backfillEmail,
      ]);
      if (quotaRes.ok) {
        quota = quotaRes.val;
      } else {
        if (signal?.aborted) throw quotaRes.err;
        quotaError = formatFriendlyMcpError(quotaRes.err, loginCommand);
      }
    } else {
      await backfillEmail;
    }
    const structuredContent = buildAccountStructuredState({
      quota,
      quotaError,
      quotaErrorEpoch: st.accountEpoch,
      includeLoginUrl: false,
    });
    const quotaMatched = Boolean(quota && structuredContent.quotaUpdatedAt);
    const emailPrefix = structuredContent.accountEmail ? `Account: ${structuredContent.accountEmail}\n` : '';
    const emailClause = structuredContent.accountEmail ? ` as ${structuredContent.accountEmail}` : '';
    const summaryText = structuredContent.pendingLogin?.state === 'pending'
      ? `Google Gemini sign-in is pending (flow ${structuredContent.pendingLogin.flowId}). Complete sign-in in your browser or open the Gemini App panel.`
      : structuredContent.signedIn
        ? quotaMatched
          ? `${emailPrefix}${formatQuotaDisplay(quota.usageInfo, quota.subscriptionInfo)}`
          : `Signed in to Google Gemini${emailClause} (${structuredContent.tierLabel}).${structuredContent.eligibleModels.length ? ` Eligible models: ${structuredContent.eligibleModels.join(', ')}.` : ''}${quotaError ? `\nQuota refresh note: ${quotaError}` : ''}`
        : `Not signed in to Google Gemini. Open the Gemini App panel to click "Sign in with Google", call gemini_account with action="login" to get a browser sign-in link, or run \`${loginCommand}\`.`;
    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent,
    };
  }

  return {
    fetchLiveQuotaSnapshot,
    buildAccountStructuredState,
    handleGeminiQuota,
    runAccountLogin,
    handleGeminiAccount,
  };
}
