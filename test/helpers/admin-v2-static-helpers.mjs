import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const root = new URL('../../src/admin-v2/', import.meta.url);
const moduleFiles = [
  'i18n.js',
  'state.js',
  'demo.js',
  'account-privacy.js',
  'account-cards.js',
  'accounts.js',
  'requests.js',
  'views.js',
  'app.js',
];
const moduleSources = await Promise.all(
  moduleFiles.map(file => readFile(new URL(file, root), 'utf8')),
);
export const source = moduleSources.join('\n');
export const html = await readFile(new URL('index.html', root), 'utf8');
export const css = await readFile(new URL('styles.css', root), 'utf8');

function stripModuleSyntax(code) {
  return code
    .replace(/^\s*import\s+(?:\{[^}]*\}|\*\s+as\s+\w+|\w+)\s+from\s+['"]\.\/[^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*export\s*\{[^}]*\};?\s*$/gm, '')
    .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, '');
}
const vmScript = moduleSources
  .map(stripModuleSyntax)
  .join('\n')
  .replace(/\nboot\(\);\s*$/, '\n');

export const plain = value => JSON.parse(JSON.stringify(value));

// Test the actual browser functions without a server, credentials, accounts or network.
export function fixture(demo = false, fetchImpl = () => { throw Error('Unexpected network'); }, { clipboard, ClipboardItem, location: locationOverride, staticDemoMeta = false } = {}) {
  const createdTexts = [];
  class StubNode {
    constructor(id = '') { this.id = id; this.dataset = {}; this.style = {}; this.open = false; this.hidden = false; this.inert = false; this.children = []; }
    addEventListener() {}
    setAttribute() {}
    removeAttribute() {}
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = [...nodes]; }
    showModal() { this.open = true; }
    focus() {}
    blur() {}
    close() { this.open = false; }
    contains() { return false; }
    getClientRects() { return []; }
    scrollIntoView() {}
  }
  const nodesById = new Map();
  const sandbox = {
    URL, URLSearchParams, Intl, Date, Number, Object, Array, JSON, String, Boolean, Blob,
    ...(ClipboardItem ? { ClipboardItem } : {}),
    setTimeout, clearTimeout, setInterval, clearInterval, AbortController, DOMException,
    Node: StubNode, CSS: { escape: value => String(value) },
    navigator: clipboard ? { clipboard } : {},
    location: { search: demo ? '?demo=1' : '', hash: '', href: `http://fixture.invalid/admin/${demo ? '?demo=1' : ''}`, origin: 'http://fixture.invalid', hostname: 'fixture.invalid', protocol: 'http:', ...locationOverride },
    history: { replaceState(_state, _title, url) { const parsed = new URL(url, sandbox.location.href); sandbox.location.href = parsed.href; sandbox.location.search = parsed.search; sandbox.location.hash = parsed.hash; } },
    document: { hidden: false, activeElement: null, documentElement: { dataset: {} }, addEventListener() {}, getElementById: id => { if (!nodesById.has(id)) nodesById.set(id, new StubNode(id)); return nodesById.get(id); }, querySelector: sel => (staticDemoMeta && sel === 'meta[name="gemini-admin-static-demo"][content="1"]' ? {} : null), querySelectorAll: () => [], createElement: () => new StubNode(), createElementNS: () => new StubNode(), createTextNode: text => { const s = String(text); createdTexts.push(s); return s; } },
    window: { addEventListener() {} }, localStorage: { getItem: () => null, setItem() {} }, fetch: fetchImpl,
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(vmScript + '\nglobalThis.subject = { STATIC_DEMO, DEMO, gatewayOrigin, gatewayBaseUrl, gatewayMcpUrl, api, versionTag, shouldShowStarPrompt, dismissStarPrompt, hasSignedInAccountOrActivity, GITHUB_REPO_URL, requestMetadata, isNormalRequest, presetSnippetText, snippet, sanitizeDiagnostics, formatRedactedBugReport, formatSingleRequestBugReport, formatResetCountdown, safeError, makeDemo, demoApi, setDemoScenario, syncDemoState, historyChecks, memoryChecks, formatBytes, overviewModelTelemetry, accountModelTelemetryView, planExcludedLabel, modelExcludedByPlan, accountModelChips, accountOkCount, compactResetLabel, compactSubscriptionLabel, keyAccessAccounts, S, words, I18N, t, toZhCN, reasonLabel, modelStateLabel, accountCoolingDown, accountNeedsSignIn, accountRoutingEligible, accountRoutingLabel, accountAttentionReasons, accountHasAttention, poolCurrentWindowSummary, accountCurrentUsagePct, SUBSCRIPTION_GROUP_ORDER, accountSubscriptionKey, subscriptionGroupLabel, sortAccounts, filteredAccounts, editableSettings, filteredRequests, addAccount, modelEvidence, localRoutingState, readableMilliseconds, quotaRowIdentity, orderedQuotaRows, applyRouteFromHash, applyPreferences, openAccountDrawer, closeAccountDrawer, renderAccountDrawer, refresh, focusRouteTarget, copyApiKey, toggleRevealKey, revealedKeys, expireSession, upstreamErrorView, prefixCacheStatsText };', context, { timeout: 2000 });
  return { ...sandbox.subject, nodesById, createdTexts, location: sandbox.location, document: sandbox.document };
}
