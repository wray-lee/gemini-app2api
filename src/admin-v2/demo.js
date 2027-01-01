'use strict';

import { L } from './i18n.js';
import {
  STATIC_DEMO,
  DEMO,
  S,
  TELEMETRY_ERROR_CATEGORIES,
  finite,
  accountCoolingDown,
  accountNeedsSignIn,
  accountRoutingEligible,
  closeDialog,
  hooks,
} from './state.js';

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
  hooks.syncDemoPrivacy?.(target.accounts);
  return target;
}
function makeDemo() {
  const now = Date.now(), ago = seconds => new Date(now - seconds * 1000).toISOString();
  const models = ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto'];
  const verified = seconds => ({ state: 'verified', checkedAt: ago(seconds) });
  const entry = (requests, successes, failures, inFlight, outputBytes, retries, softErrors, quotaErrors, errorCounts, lastUsedAt) => ({
    requests, successes, failures, inFlight, outputBytes, retries, softErrors, quotaErrors,
    errorCounts: { quota: 0, auth: 0, precondition: 0, transient: 0, soft_error: 0, protocol: 0, other: 0, ...errorCounts },
    lastUsedAt,
  });
  const accounts = [
    {
      id: 'acct_primary', label: 'Primary workspace', enabled: true, priority: 0, status: 'ready', authenticationStatus: 'signed_in', cooldownUntil: null, lastUsedAt: ago(12), inFlight: STATIC_DEMO ? 1 : 2, requests: 1842, successes: STATIC_DEMO ? 1833 : 1832, failures: 8,
      demoHistory: true, demoMemory: false, demoWatermark: false,
      quota: STATIC_DEMO ? demoUsage(0) : { source: 'unknown', remainingPercent: null, updatedAt: null },
      subscription: { source: 'official', status: 'ok', tier: 'pro', updatedAt: ago(600) },
      ...(STATIC_DEMO ? { terms: { status: 'accepted', acceptedAt: ago(86400), version: 1 } } : {}),
      modelStates: { 'gemini-neon': verified(120), 'gemini-carbon': verified(240), 'gemini-helium': verified(60), 'gemini-auto': verified(300) },
      modelTelemetry: {
        'gemini-helium': entry(1120, 1114, 5, 1, 4820480, 4, 1, 2, { quota: 2, transient: 1, soft_error: 1, protocol: 1 }, ago(12)),
        'gemini-auto': entry(394, 393, 1, 0, 1343488, 1, 0, 0, { transient: 1 }, ago(30)),
        'gemini-neon': entry(540, 537, 2, 1, 2359296, 2, 1, 1, { quota: 1, soft_error: 1 }, ago(45)),
      },
    },
    {
      id: 'acct_secondary', label: 'Secondary workspace', enabled: true, priority: 0, status: 'ready', authenticationStatus: 'signed_in', cooldownUntil: null, lastUsedAt: ago(38), inFlight: 1, requests: 946, successes: 941, failures: 4,
      demoHistory: true, demoMemory: false, demoWatermark: false,
      quota: STATIC_DEMO ? demoUsage(1) : { source: 'unknown', remainingPercent: null, updatedAt: null },
      subscription: { source: 'official', status: 'ok', tier: 'pro', updatedAt: ago(480) },
      terms: { status: 'accepted', acceptedAt: ago(86400), version: 1 },
      modelStates: { 'gemini-neon': verified(180), 'gemini-helium': verified(90), 'gemini-auto': verified(420) },
      modelTelemetry: {
        'gemini-helium': entry(580, 577, 2, 1, 2146304, 2, 1, 1, { quota: 1, soft_error: 1 }, ago(38)),
        'gemini-neon': entry(266, 265, 1, 0, 983040, 1, 0, 0, { precondition: 1 }, ago(120)),
        'gemini-auto': entry(100, 99, 1, 0, 245760, 1, 0, 0, { protocol: 1 }, ago(310)),
      },
    },
    {
      id: 'acct_reserve', label: 'Reserve account', enabled: true, priority: -10, status: 'ready', authenticationStatus: 'signed_in', cooldownUntil: null, lastUsedAt: ago(280), inFlight: 0, requests: 218, successes: 212, failures: 6,
      demoHistory: true, demoMemory: false, demoWatermark: true,
      quota: STATIC_DEMO ? demoUsage(2) : { source: 'unknown', remainingPercent: null, updatedAt: null },
      subscription: { source: 'official', status: 'ok', tier: 'plus', updatedAt: ago(900) },
      terms: { status: 'accepted', acceptedAt: ago(86400), version: 1 },
      planExcludedModels: ['gemini-neon', 'gemini-carbon'],
      modelStates: { 'gemini-helium': verified(280), 'gemini-auto': verified(640) },
      modelTelemetry: {
        'gemini-helium': entry(132, 129, 3, 0, 512000, 3, 1, 1, { quota: 1, transient: 1, soft_error: 1 }, ago(280)),
        'gemini-neon': entry(62, 60, 2, 0, 229376, 1, 0, 1, { quota: 1, transient: 1 }, ago(640)),
        'gemini-auto': entry(24, 23, 1, 0, 61440, 0, 0, 0, { other: 1 }, ago(1420)),
      },
    },
    {
      id: 'acct_reconnect', label: 'Reconnect needed', enabled: false, priority: 0, status: 'login_required', authenticationStatus: 'login_required', cooldownUntil: null, lastUsedAt: ago(86400), inFlight: 0, requests: 126, successes: 124, failures: 2,
      quota: { source: 'unknown', remainingPercent: null, updatedAt: null },
      subscription: { source: 'unknown', status: 'unknown', tier: 'unknown', updatedAt: null },
      modelTelemetry: {
        'gemini-helium': entry(72, 71, 1, 0, 262144, 0, 0, 0, { auth: 1 }, ago(86400)),
        'gemini-neon': entry(38, 37, 1, 0, 131072, 0, 0, 0, { auth: 1 }, ago(90200)),
        'gemini-auto': entry(16, 16, 0, 0, 36864, 0, 0, 0, {}, ago(94800)),
      },
    },
  ];
  const requests = Array.from({ length: 64 }, (_, i) => ({ id: `req_demo_${String(6400 - i).padStart(5, '0')}`, at: ago(i * 22 + 12), path: i % 11 === 0 ? '/v1/images/generations' : i % 13 === 0 ? '/mcp' : i % 6 === 2 ? '/v1beta/models:streamGenerateContent' : i % 5 === 1 ? '/v1/messages' : i % 4 ? '/v1/chat/completions' : '/v1/responses', model: ['gemini-helium', 'gemini-neon', 'gemini-auto'][i % 3], accountId: i % 5 === 0 ? 'acct_reserve' : i % 2 ? 'acct_primary' : 'acct_secondary', status: i % 17 === 5 ? 429 : i % 23 === 12 ? 502 : 200, durationMs: 360 + ((i * 237 + 103) % 1850) + (i % 9 === 0 ? 900 : 0), errorCode: i % 17 === 5 ? 'RATE_LIMITED' : i % 23 === 12 ? 'UPSTREAM_UNAVAILABLE' : null, toolCalls: i % 6 === 0 ? 1 : 0, continued: i % 3 === 1, prefixCacheStatus: i % 3 === 1 ? 'hit' : i % 7 === 0 ? 'bypass' : i % 5 === 0 ? 'seed' : 'miss', ...(i % 7 === 0 ? { prefixCacheBypassReason: 'media' } : {}) }));
  const sessions = Array.from({ length: 8 }, (_, i) => ({ id: `sess_demo_${String(i + 1).padStart(3, '0')}`, accountId: i % 2 ? 'acct_secondary' : 'acct_primary', turns: [12, 6, 3, 8, 2, 17, 4, 1][i], lastUsedAt: ago(i * 58 + 12), inFlight: i < 3 ? 1 : 0 }));
  const settings = { host: '127.0.0.1', port: 18989, timeoutMs: 120000, maxConcurrent: 6, maxRequestImages: 24, queueWaitMs: 0, queueMaxPending: 16, downgradeBackoffRetries: 0, defaultReasoningEffort: '', effectiveDefaultReasoningEffort: 'high', maxRecoveryRetries: null, effectiveMaxRecoveryRetries: null, chatStreamThoughts: false, streamToolCalls: false, quotaFailoverEnabled: true, emptyResponseFailoverEnabled: true, automaticRecoveryEnabled: true, liveValidationLocked: false, prefixCacheEnabled: true, autoDeleteConversations: true, maxBodyBytes: 4194304, continuation: false, allowRemoteImages: false, mcpEnabled: true, nativeYoutubeEnabled: false, sessionTtlMs: 1800000, maxSessions: 256, outboundUserAgent: '', effectiveOutboundUserAgent: 'node', runtimeFacts: { prefixCacheMaxEntries: 128, prefixCacheMaxPerOwner: 8, prefixCacheIdleTtlMinutes: 60, prefixCacheMaxAgeMinutes: 180, maxTools: 256, maxToolDeclarationBytes: 524288, nativeSearchMaxPromptBytes: 16384, http2PingIntervalMs: 15000, routingPolicyMode: 'all_eligible_accounts', configuredAccountCount: null } };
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
    keys: [{ id: 'key_demo_client', label: 'Development client', secret: 'DEMO_ONLY_CLIENT_KEY_9f2b', preview: 'DEMO_O••••••9f2b', copyable: true, createdAt: ago(1250), lastUsedAt: ago(12), revokedAt: null, allowedAccountIds: null }, { id: 'key_demo_automation', label: 'Local automation', secret: 'DEMO_ONLY_AUTOMATION_KEY_4c8a', preview: 'DEMO_O••••••4c8a', copyable: true, createdAt: ago(86400), lastUsedAt: ago(76), revokedAt: null, allowedAccountIds: ['acct_reserve', 'acct_secondary'] }, { id: 'key_demo_retired', label: 'Retired test client', preview: null, copyable: false, createdAt: ago(172800), lastUsedAt: ago(86400), revokedAt: ago(7200), allowedAccountIds: null }],
  });
}
const demo = DEMO ? makeDemo() : null;
let demoBulkJob = null;
function demoUsage(index = 0) {
  return { source: 'official', provider: 'google-robin', status: 'ok', remainingPercent: null, updatedAt: new Date().toISOString(), usageRows: [
    { label: 'Weekly limit', providerPercent: 48 + index * 6, percentMeaning: 'used', timestampMeaning: 'window_refresh', providerTimestamp: new Date(Date.now() + 2 * 86400000).toISOString() },
    { label: 'Current usage', providerPercent: 16 + index * 9, percentMeaning: 'used', timestampMeaning: 'window_refresh', providerTimestamp: new Date(Date.now() + 7200000).toISOString() },
  ] };
}
function setDemoScenario(value) {
  if (!DEMO || S.loading || S.settingsBusy || S.testBusy) return;
  closeDialog(); S.demoScenario = value; S.demoFault = value === 'failure';
  if (S.demoFault) { hooks.refresh(); return; }
  const fixture = makeDemo();
  if (value === 'empty') { fixture.accounts = []; fixture.sessions = []; fixture.failovers = []; fixture.requests = []; fixture.audit = []; fixture.keys = []; fixture.keyCount = 0; fixture.metrics = { requests: 0, errors: 0, active: 0, successRate: null, p50Ms: null, p95Ms: null }; fixture.modelTelemetry = emptyDemoModelTelemetry(fixture.models); fixture.prefixCache = { ...fixture.prefixCache, entries: 0, available: 0, leased: 0, hits: 0, misses: 0, seeds: 0, fallbacks: 0, bypasses: 0, evictions: 0, savedWireBytes: 0, accounts: [] }; }
  if (value === 'auth') { fixture.accounts[0].status = 'auth_error'; fixture.accounts[0].authenticationStatus = 'auth_error'; fixture.accounts[1].status = 'login_required'; fixture.accounts[1].authenticationStatus = 'login_required'; }
  if (value === 'quota') fixture.accounts.forEach((a, i) => { a.quota = demoUsage(i); });
  syncDemoState(fixture);
  Object.keys(demo).forEach(key => delete demo[key]); Object.assign(demo, fixture);
  S.keys = null; S.keyAccounts = null; S.settings = null; S.draft = null; S.diagnostics = null; S.diagnosticsAt = null; S.diagnosticsOpen = false; S.diagnosticsBusy = false; S.prefixCache = null; S.prefixCacheBusy = false; S.prefixCacheError = ''; S.settingsError = ''; S.settingsSaved = false; S.output = ''; S.testError = ''; hooks.refresh();
}
function demoAllowedAccountIds(ids) {
  if (ids === undefined || ids === null) return null;
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw { code: 'INVALID_ROUTING_ACCOUNT_IDS', status: 400 };
  if (ids.some(id => !demo.accounts.some(a => a.id === id))) throw { code: 'UNKNOWN_ACCOUNT_IDS', status: 400 };
  return [...new Set(ids)].sort();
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
    if (path === '/diagnostics') {
      syncDemoState();
      const byTier = {};
      for (const a of demo.accounts) { const tier = a.subscription?.tier || 'unknown'; byTier[tier] = (byTier[tier] || 0) + 1; }
      const { accounts: _pcAccounts, ...pcSummary } = demo.prefixCache || {};
      const { host: _host, outboundUserAgent, effectiveOutboundUserAgent, ...restSettings } = demo.settings || {};
      const safeSettings = {
        ...clone(restSettings),
        hostClass: 'loopback',
        outboundUserAgentConfigured: Boolean(typeof outboundUserAgent === 'string' && outboundUserAgent.trim()),
        effectiveOutboundUserAgentIsDefault: !effectiveOutboundUserAgent || effectiveOutboundUserAgent === 'node',
      };
      return {
        demo: true, version: demo.version, mode: demo.mode, toolProtocol: demo.toolProtocol, ready: demo.ready, uptimeSeconds: demo.uptimeSeconds,
        runtime: { nodeVersion: 'demo', platform: 'browser', arch: 'synthetic' },
        metrics: clone(demo.metrics), prefixCache: clone(pcSummary), modelTelemetry: clone(demo.modelTelemetry),
        accountCounts: { total: demo.accounts.length, ready: demo.accounts.filter(accountRoutingEligible).length },
        accountSummary: { total: demo.accounts.length, enabled: demo.accounts.filter(a => a.enabled).length, disabled: demo.accounts.filter(a => !a.enabled).length, routable: demo.accounts.filter(accountRoutingEligible).length, byTier },
        recentErrors: demo.requests.filter(r => r.status >= 400).slice(0, 5).map(({ id: _id, accountId: _acc, ...rest }) => clone(rest)),
        recentFailovers: demo.failovers.map(f => ({ at: f.at, reason: f.reason })),
        settings: safeSettings,
      };
    }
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
      const next = { ...data };
      if (Object.hasOwn(next, 'priority')) {
        if (next.priority === null) next.priority = 0;
        else if (typeof next.priority !== 'number' || !Number.isSafeInteger(next.priority) || next.priority < -100 || next.priority > 100)
          throw { code: 'INVALID_ACCOUNT_PRIORITY', status: 400 };
      }
      Object.assign(a, next);
      if (typeof next?.enabled === 'boolean') a.status = next.enabled ? (a.authenticationStatus === 'auth_error' ? 'auth_error' : a.authenticationStatus === 'signed_in' ? 'ready' : 'login_required') : 'disabled';
      syncDemoState();
      audit('account.updated', id);
    } else if (method === 'DELETE') {
      demo.accounts = demo.accounts.filter(a => a.id !== id);
      for (const key of demo.keys) if (Array.isArray(key.allowedAccountIds)) key.allowedAccountIds = key.allowedAccountIds.filter(accountId => accountId !== id);
      syncDemoState();
      audit('account.removed', id);
    }
    return {};
  }
  if (path === '/keys' && method === 'POST') { const allowedAccountIds = demoAllowedAccountIds(data?.allowedAccountIds), id = `key_demo_${Date.now()}`, secret = 'DEMO_ONLY_NOT_A_REAL_KEY_7a4e9f2b'; demo.keys.push({ id, label: data.label, secret, preview: 'DEMO_O••••••9f2b', copyable: true, createdAt: new Date().toISOString(), lastUsedAt: null, revokedAt: null, allowedAccountIds }); demo.keyCount++; audit('key.created', data.label); return { id, label: data.label, key: secret, preview: 'DEMO_O••••••9f2b', copyable: true, allowedAccountIds: clone(allowedAccountIds) }; }
  const keyReveal = /^\/keys\/([^/]+)\/reveal$/.exec(path);
  if (keyReveal && method === 'POST') { const id = decodeURIComponent(keyReveal[1]), key = demo.keys.find(k => k.id === id && !k.revokedAt); if (!key) throw { code: 'KEY_NOT_FOUND', status: 404 }; if (!key.secret) throw { code: 'KEY_SECRET_UNAVAILABLE', status: 409 }; audit('key.revealed', key.label); return { id: key.id, label: key.label, key: key.secret }; }
  if (path.startsWith('/keys/') && method === 'PATCH') {
    const id = decodeURIComponent(path.slice('/keys/'.length)), key = demo.keys.find(k => k.id === id && !k.revokedAt);
    if (!key) throw { code: 'KEY_NOT_FOUND', status: 404 };
    const update = {};
    if (Object.hasOwn(data || {}, 'label')) update.label = data.label;
    if (Object.hasOwn(data || {}, 'allowedAccountIds')) update.allowedAccountIds = demoAllowedAccountIds(data.allowedAccountIds);
    if (!Object.keys(update).length) throw { code: 'INVALID_KEY_UPDATE', status: 400 };
    Object.assign(key, update); audit('key.updated', key.label);
    const { secret: _secret, ...rest } = key; return clone(rest);
  }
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
  if (path === '/settings' && method === 'PATCH') {
    Object.assign(demo.settings, data);
    if (Object.hasOwn(data || {}, 'defaultReasoningEffort')) {
      demo.settings.effectiveDefaultReasoningEffort = data.defaultReasoningEffort || 'high';
    }
    if (Object.hasOwn(data || {}, 'maxRecoveryRetries')) {
      demo.settings.effectiveMaxRecoveryRetries = data.maxRecoveryRetries;
    }
    if (data?.prefixCacheEnabled === false && demo.prefixCache) { demo.prefixCache.enabled = false; demo.prefixCache.entries = 0; demo.prefixCache.available = 0; demo.prefixCache.leased = 0; demo.prefixCache.accounts = demo.prefixCache.accounts.map(a => ({ ...a, entries: 0, available: 0, leased: 0, turns: 0 })); } else if (data?.prefixCacheEnabled === true && demo.prefixCache) { demo.prefixCache.enabled = true; }
    audit('settings.updated', 'runtime');
    return clone(demo.settings);
  }
  if (path === '/playground' && method === 'POST') return { model: data.model, choices: [{ message: { role: 'assistant', content: L('The demo is working. This is a fixed synthetic response, not model output. Your message was not sent to a provider.', '示範運作正常。這是固定的合成回應，並非模型輸出。你的訊息沒有發送至供應商。') }, finish_reason: 'stop' }] };
  throw { code: 'DEMO_ONLY' };
}

hooks.demoApi = demoApi;

export {
  syncDemoAccountRouting,
  emptyDemoTelemetryEntry,
  emptyDemoModelTelemetry,
  summarizeDemoModelTelemetry,
  syncDemoState,
  makeDemo,
  demoUsage,
  setDemoScenario,
  demoApi,
};
