import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const root = new URL('../../src/admin-v2/', import.meta.url);
export const source = await readFile(new URL('app.js', root), 'utf8');
export const html = await readFile(new URL('index.html', root), 'utf8');
export const css = await readFile(new URL('styles.css', root), 'utf8');

export const plain = value => JSON.parse(JSON.stringify(value));

// Test the actual browser functions without a server, credentials, accounts or network.
export function fixture(demo = false, fetchImpl = () => { throw Error('Unexpected network'); }, { clipboard, ClipboardItem } = {}) {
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
    location: { search: demo ? '?demo=1' : '', hash: '', href: `http://fixture.invalid/admin/${demo ? '?demo=1' : ''}`, origin: 'http://fixture.invalid', protocol: 'http:' },
    history: { replaceState(_state, _title, url) { const parsed = new URL(url, sandbox.location.href); sandbox.location.href = parsed.href; sandbox.location.search = parsed.search; sandbox.location.hash = parsed.hash; } },
    document: { hidden: false, activeElement: null, documentElement: { dataset: {} }, addEventListener() {}, getElementById: id => { if (!nodesById.has(id)) nodesById.set(id, new StubNode(id)); return nodesById.get(id); }, querySelector: () => null, querySelectorAll: () => [], createElement: () => new StubNode(), createElementNS: () => new StubNode(), createTextNode: text => { const s = String(text); createdTexts.push(s); return s; } },
    window: { addEventListener() {} }, localStorage: { getItem: () => null, setItem() {} }, fetch: fetchImpl,
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(source.replace(/\nboot\(\);\s*$/, '\n') + '\nglobalThis.subject = { api, versionTag, shouldShowStarPrompt, dismissStarPrompt, hasSignedInAccountOrActivity, GITHUB_REPO_URL, requestMetadata, isNormalRequest, presetSnippetText, snippet, sanitizeDiagnostics, safeError, makeDemo, demoApi, setDemoScenario, syncDemoState, formatBytes, overviewModelTelemetry, accountModelTelemetryView, planExcludedLabel, modelExcludedByPlan, accountModelChips, S, words, I18N, t, toZhCN, reasonLabel, modelStateLabel, accountCoolingDown, accountNeedsSignIn, accountRoutingEligible, accountRoutingLabel, accountAttentionReasons, accountHasAttention, poolCurrentWindowSummary, filteredAccounts, editableSettings, filteredRequests, addAccount, modelEvidence, localRoutingState, readableMilliseconds, quotaRowIdentity, orderedQuotaRows, applyRouteFromHash, openAccountDrawer, closeAccountDrawer, renderAccountDrawer, refresh, focusRouteTarget, copyApiKey, toggleRevealKey, revealedKeys, expireSession, upstreamErrorView, prefixCacheStatsText };', context, { timeout: 2000 });
  return { ...sandbox.subject, nodesById, createdTexts, location: sandbox.location };
}
