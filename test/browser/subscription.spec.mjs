import { test, expect } from '@playwright/test';
import { fixture } from '../gateway-fixture.mjs';
import { varintField as v } from '../../native-wire/protobuf.mjs';
const snapshot = (tier = 2) => v(21, tier);
test.beforeEach(async ({ context }) => {
  // Isolate explicit subscription lookups from the separately tested usage scheduler.
  await context.addInitScript(() => localStorage.setItem('gemini_quota_auto', 'false'));
});

for (const lang of ['en', 'zh-HK', 'zh-CN']) test('History check warns when OFF and drawer toggle requires explicit confirmation: ' + lang, async ({ page }) => {
  let history = false, reads = 0, writes = [], fakeNow = Date.now();
  const f = await fixture({
    adminPassword: '',
    historyFetch: async () => { reads++; return history; },
    historyUpdate: async (_id, enabled) => { writes.push(enabled); history = enabled; },
  });
  f.app.accounts.now = () => fakeNow;
  try {
    await page.addInitScript(value => localStorage.setItem('gemini_lang', value), lang);
    await page.setViewportSize({width:390,height:844});
    await page.goto(f.base + '/admin/#accounts');
    await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
    const panel = page.locator('#account-drawer [data-history="acc-0"]');
    await expect(panel.locator('[data-action="toggle-history"]')).toHaveCount(0);
    await expect(page.locator('#disable-all-history, [data-action="check-privacy"]')).toHaveCount(0);
    expect(reads).toBe(0);
    await panel.locator('[data-action="check-history"]').click();
    if (lang === 'en') {
      await expect(panel.locator('[data-history-status]')).toHaveText('Off');
      await expect(panel).toContainText('forces Auto');
    }
    await expect(panel.locator('[data-action="toggle-history"]')).toHaveCount(1);
    expect(reads).toBe(1);
    expect(writes).toEqual([]);
    // Cancelling confirmation sends zero writes.
    await panel.locator('[data-action="toggle-history"]').click();
    await expect(page.locator('#action-dialog')).toBeVisible();
    await page.locator('#dialog-cancel').click();
    await expect(page.locator('#action-dialog')).toBeHidden();
    expect(writes).toEqual([]);
    // Confirming toggles History ON and verifies via read-back.
    await panel.locator('[data-action="toggle-history"]').click();
    await page.locator('#dialog-confirm').click();
    if (lang === 'en') await expect(panel.locator('[data-history-status]')).toHaveText('On');
    await expect.poll(() => writes.length).toBe(1);
    expect(writes).toEqual([true]);
    expect(reads).toBe(2);
    // Turning back OFF also requires confirmation.
    await panel.locator('[data-action="toggle-history"]').click();
    await page.locator('#dialog-confirm').click();
    if (lang === 'en') await expect(panel.locator('[data-history-status]')).toHaveText('Off');
    await expect.poll(() => writes.length).toBe(2);
    expect(writes).toEqual([true, false]);
    expect(reads).toBe(3);
    expect(await panel.evaluate(n => n.scrollWidth <= n.clientWidth + 1)).toBe(true);
  } finally { await f.close(); }
});

test('Accounts checks status automatically, highlights History OFF, and supports confirmed bulk Turn on all', async ({ page }) => {
  const reads = [], plans = [], writes = [];
  const values = new Map([['acc-0', true], ['acc-1', true], ['acc-2', false], ['acc-3', null]]);
  let inFlight = 0, peak = 0;
  const f = await fixture({ adminPassword: '', accountCount: 6,
    routingAccountIds: ['acc-0','acc-1','acc-2','acc-3','acc-4'],
    subscriptionFetch: async id => { plans.push(id); return { payload: snapshot() }; },
    historyFetch: async id => {
      inFlight++; peak = Math.max(inFlight, peak); reads.push(id);
      await new Promise(resolve => setTimeout(resolve, 15)); inFlight--; return values.get(id);
    },
    historyUpdate: async (id, enabled) => { writes.push([id, enabled]); values.set(id, enabled); },
  });
  f.app.accounts.getValidAccessToken = async id => id;
  f.store.data.accounts[4].enabled = false;
  try {
    await page.goto(f.base + '/admin/#accounts');
    await expect(page.locator('#auto-refresh')).not.toBeChecked();
    expect(reads).toEqual([]);
    await page.locator('#auto-refresh').check();
    await expect(page.locator('#disable-all-history')).toHaveCount(0);
    await expect(page.locator('#refresh-account-status')).toBeEnabled();
    await expect.poll(() => reads.length).toBe(4);
    expect(reads.slice().sort()).toEqual([...values.keys()]);
    expect(plans.slice().sort()).toEqual([...values.keys()]);
    expect(peak).toBeLessThanOrEqual(2);
    await expect(page.locator('[data-status-strip="acc-0"] .plan-pill')).toHaveText('Pro');
    await expect(page.locator('[data-status-strip="acc-0"] .plan-pill')).toHaveAttribute('title', 'Google AI Pro');
    await expect(page.locator('[data-account-card="acc-0"] .history-chip')).toHaveCount(0);
    await expect(page.locator('[data-account-card="acc-2"] .history-chip[data-history-state="off"]')).toContainText('History OFF');
    await expect(page.locator('#history-pulse')).toContainText('2 / 4');
    await expect(page.locator('#history-pulse')).toContainText('1 off');
    await expect(page.locator('#enable-all-history')).toBeVisible();
    // Bulk turn-on requires confirmation; cancel is inert.
    await page.locator('#enable-all-history').click();
    await expect(page.locator('#action-dialog')).toBeVisible();
    await page.locator('#dialog-cancel').click();
    expect(writes).toEqual([]);
    // Confirm enables only the History-OFF account (acc-2).
    await page.locator('#enable-all-history').click();
    await page.locator('#dialog-confirm').click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes).toEqual([['acc-2', true]]);
    await expect(page.locator('[data-account-card="acc-2"] .history-chip')).toHaveCount(0);
    await expect(page.locator('#enable-all-history')).toHaveCount(0);
    expect(f.seen).toHaveLength(0);
  } finally { await f.close(); }
});

test('Version checks are opt-in, manual checks show a trusted release link, and no installation runs', async ({ page }) => {
  const calls = [];
  const f = await fixture({adminPassword:'', checkUpdates:async ({manual})=>{
    calls.push(manual);return { current:'1.0.0', latest:'1.1.0',available:true,checkedAt:Date.now() };
  }});
  try {
    await page.goto(f.base+'/admin/#settings');
    await expect(page.locator('#auto-version-check')).not.toBeChecked();
    expect(calls).toEqual([]);
    await page.locator('#check-version').click();
    await expect(page.locator('#update-status')).toContainText('New version: v1.1.0');
    await expect(page.locator('#software-update a')).toHaveAttribute('href','https://github.com/ShawTim/gemini-app2api/releases/latest');
    await page.locator('#auto-version-check').check();
    await page.goto(f.base+'/admin/#accounts'); await page.reload();
    await expect(page.locator('#update-notice')).toContainText('v1.1.0');
    expect(calls).toEqual([true,false]); expect(f.seen).toHaveLength(0);
  } finally { await f.close(); }
});

test('subscription lookup is explicit, account scoped, bilingual and clear about failed cached data', async ({ page }) => {
  let calls = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture({ adminPassword: '', subscriptionFetch: async () => {
    calls++; await gate;
    if (calls > 1) throw Object.assign(Error('Synthetic'), { code: 'SUBSCRIPTION_TIMEOUT', status: 504 });
    return { payload: snapshot(), observedAt: new Date().toISOString() };
  } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  try {
    await page.setViewportSize({ width: 1440, height: 950 });
    await page.goto(f.base + '/admin/#accounts');
    await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
    const row = page.locator('#account-drawer [data-subscription="acc-0"]');
    await expect(row).toBeVisible(); await expect(row.locator('[data-subscription-tier]')).toHaveText('Unknown');
    expect(calls).toBe(0);
    const button = row.locator('[data-action="refresh-subscription"]');
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(button).toBeDisabled();
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('account-drawer');
    release();
    await expect(row.locator('[data-subscription-tier]')).toHaveText('Google AI Pro');
    await expect(button).toBeFocused();
    await expect(row.locator('[data-subscription-feedback]')).toContainText('Google GetUserStatus');
    await expect(row.locator('[data-subscription-observed]')).toBeVisible();
    // Repeating within the 30s local throttle preserves the confirmed tier badge and shows friendly copy.
    await button.click();
    await expect(row.locator('[data-subscription-tier]')).toHaveText('Google AI Pro');
    await expect(row.locator('[data-subscription-feedback]')).toContainText('SUBSCRIPTION_REFRESH_THROTTLED');
    await expect(row.locator('[data-subscription-feedback]')).not.toContainText('Current tier unknown');
    expect(calls).toBe(1);
    await page.keyboard.press('Escape');
    await page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]').click();
    await expect(page.locator('#account-drawer [data-subscription="acc-1"] [data-subscription-tier]')).toHaveText('Unknown');
    await page.keyboard.press('Escape');
    await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
    expect(calls).toBe(1); expect(f.seen).toHaveLength(0);
    f.app.accounts.subscriptionAttempts.clear();
    await button.click();
    await expect(row.locator('[data-subscription-tier]')).toHaveText('Unknown');
    await expect(row.locator('[data-subscription-feedback]')).toContainText('SUBSCRIPTION_TIMEOUT');
    await expect(row.locator('[data-subscription-feedback]')).toContainText('Last confirmed: Google AI Pro');
    expect(calls).toBe(2);
    await page.keyboard.press('Escape');
    await page.locator('#lang-zh-HK').click();
    await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
    await expect(row.locator('[data-subscription-tier]')).toHaveText('未知');
    await expect(button).toHaveText('查詢訂閱');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(row).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('A confirmed Jio promotion is shown alongside Pro and explains the Carbon exclusion', async ({ page }) => {
  const f = await fixture({ adminPassword: '', subscriptionFetch: async () => ({ payload: Buffer.concat([snapshot(2), v(33, 2)]) }) });
  try {
    await page.goto(f.base + '/admin/#accounts');
    const card = page.locator('[data-account-card="acc-0"]');
    await card.locator('[data-action="open-drawer"]').click();
    const drawer = page.locator('#account-drawer');
    await drawer.locator('[data-action="refresh-subscription"]').click();
    await expect(drawer.locator('[data-subscription-tier]')).toHaveText('Google AI Pro · Jio');
    await expect(drawer.locator('[data-subscription-feedback]')).toContainText('high-resolution images');
    await expect(drawer.locator('[data-provider-model="gemini-carbon"]')).toContainText('Jio · not routed');
    await expect(drawer.locator('[data-provider-model="gemini-neon"]')).not.toHaveAttribute('data-plan-excluded', 'true');
    await expect(card.locator('[data-status-strip="acc-0"] .plan-pill')).toHaveText('Pro·Jio');
    await expect(card.locator('[data-status-strip="acc-0"] .plan-pill')).toHaveAttribute('title', 'Google AI Pro · Jio');
  } finally { await f.close(); }
});

test('unrecognized Google subscription enum remains unknown rather than guessed from access', async ({ page }) => {
  const f = await fixture({ adminPassword: '', subscriptionFetch: async () => ({ payload: snapshot(99) }) });
  try {
    await page.goto(f.base + '/admin/#accounts');
    await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
    const row = page.locator('#account-drawer [data-subscription="acc-0"]');
    await row.locator('[data-action="refresh-subscription"]').click();
    await expect(row.locator('[data-subscription-tier]')).toHaveText('Unknown');
    await expect(row).toContainText('Not checked or no recognized tier returned.');
    expect(f.seen).toHaveLength(0);
  } finally { await f.close(); }
});

test('confirmed Free subscription clears stale pre-Free Neon access badge on card and drawer and excludes published Helium while keeping Helium Low', async ({ page }) => {
  const preFreeAt = Date.parse('2026-10-25T12:00:00.000Z');
  const f = await fixture({ adminPassword: '', subscriptionFetch: async () => ({ payload: snapshot(1), observedAt: '2026-10-28T12:00:00.000Z' }) });
  f.store.data.accounts[0].providerStates = {
    'gemini-neon': { state: 'verified', checkedAt: preFreeAt, mode: 3, attributionVerified: true },
    'gemini-helium': { state: 'verified', checkedAt: preFreeAt, mode: 1, attributionVerified: true },
  };
  f.store.save();
  try {
    await page.goto(f.base + '/admin/#accounts');
    const card = page.locator('[data-account-card="acc-0"]');
    await card.locator('[data-action="open-drawer"]').click();
    await expect(page.locator('#account-drawer [data-provider-model="gemini-neon"]')).toHaveAttribute('data-provider-state', 'verified');
    const subRow = page.locator('#account-drawer [data-subscription="acc-0"]');
    await subRow.locator('[data-action="refresh-subscription"]').click();
    await expect(subRow.locator('[data-subscription-tier]')).toHaveText('Free');
    const neonRow = page.locator('#account-drawer [data-provider-model="gemini-neon"]');
    await expect(neonRow).toHaveAttribute('data-provider-state', 'unverified');
    await expect(neonRow).toHaveAttribute('data-plan-excluded', 'true');
    await expect(neonRow).toContainText('Requires Pro / Ultra · not routed');
    const carbonRow = page.locator('#account-drawer [data-provider-model="gemini-carbon"]');
    await expect(carbonRow).toHaveAttribute('data-plan-excluded', 'true');
    await expect(carbonRow).toContainText('Requires Pro / Ultra · not routed');
    await expect(carbonRow).not.toContainText('Free plan');
    const heliumRow = page.locator('#account-drawer [data-provider-model="gemini-helium"]');
    await expect(heliumRow).toHaveAttribute('data-provider-state', 'verified');
    await expect(heliumRow).toHaveAttribute('data-plan-excluded', 'true');
    await expect(heliumRow).toContainText('Free plan · not routed (use auto)');
    const autoRow = page.locator('#account-drawer [data-provider-model="gemini-auto"]');
    await expect(autoRow).not.toHaveAttribute('data-plan-excluded', 'true');
    await expect(page.locator('#account-drawer [data-provider-model="gemini-helium-low"]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(card.locator('[data-status-strip="acc-0"] .plan-pill')).toHaveText('Free');
  } finally { await f.close(); }
});

test('Admin Memory panel strongly recommends turning off Memory and supports one-click bulk disable and drawer toggle', async ({ page }) => {
  const mem = new Map([['acc-0', true], ['acc-1', false]]);
  const updates = [];
  const f = await fixture({
    adminPassword: '',
    accountCount: 2,
    historyFetch: async () => true,
    memoryFetch: async id => mem.get(id),
    memoryUpdate: async (id, enabled) => { updates.push([id, enabled]); mem.set(id, enabled); },
  });
  f.app.accounts.getValidAccessToken = async id => id;
  try {
    await page.goto(f.base + '/admin/#accounts');
    await page.locator('#refresh-account-status').click();
    await expect(page.locator('#memory-panel')).toHaveAttribute('data-memory-risk', 'on');
    await expect(page.locator('[data-account-card="acc-0"] .memory-chip')).toHaveAttribute('data-memory-state', 'on');
    await expect(page.locator('[data-account-card="acc-1"] .memory-chip')).toHaveCount(0);
    await page.locator('#disable-all-memory').click();
    await page.locator('#action-dialog button.danger').first().click();
    await expect(page.locator('#memory-panel')).toHaveAttribute('data-memory-risk', 'clear');
    await expect(page.locator('[data-account-card="acc-0"] .memory-chip')).toHaveCount(0);
    expect(updates).toEqual([['acc-0', false]]);

    await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
    const mSection = page.locator('#account-drawer [data-memory="acc-0"]');
    await expect(mSection.locator('[data-memory-status]')).toHaveText('Off');
    await mSection.locator('[data-action="toggle-memory"]').click();
    await page.locator('#action-dialog button.danger').first().click();
    await expect(mSection.locator('[data-memory-status]')).toHaveText('On');
    expect(updates).toEqual([['acc-0', false], ['acc-0', true]]);
  } finally { await f.close(); }
});

test('Media Watermark scan detects ON and unset accounts, disables in batch, and toggles in drawer', async ({ page }) => {
  const wm = new Map([['acc-0', true], ['acc-1', null], ['acc-2', false]]);
  const updates = [];
  const f = await fixture({
    adminPassword: '',
    accountCount: 3,
    historyFetch: async () => true,
    memoryFetch: async () => false,
    watermarkFetch: async id => wm.get(id),
    watermarkUpdate: async (id, enabled) => { updates.push([id, enabled]); wm.set(id, enabled); },
  });
  f.app.accounts.getValidAccessToken = async id => id;
  try {
    await page.goto(f.base + '/admin/#accounts');
    await page.locator('#refresh-account-status-panel').click();
    await expect(page.locator('#disable-all-watermark')).toHaveText('Lock Watermark off (2)');
    await expect(page.locator('#memory-progress')).toContainText('Watermark: 1 on · 1 unset');

    // Inspect unset account (acc-1) in drawer before batch off, and confirm 30s-throttled re-check preserves Default (unset)
    await page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]').click();
    const wUnset = page.locator('#account-drawer [data-watermark="acc-1"]');
    await expect(wUnset.locator('[data-watermark-status]')).toHaveText('Default (unset)');
    await expect(wUnset.locator('[data-action="toggle-watermark"]')).toHaveText('Turn off Watermark');
    await wUnset.locator('[data-action="check-watermark"]').click();
    await expect(wUnset.locator('[data-watermark-status]')).toHaveText('Default (unset)');
    await expect(wUnset.locator('[data-action="toggle-watermark"]')).toHaveText('Turn off Watermark');
    await expect(page.locator('#account-drawer [data-history="acc-1"]')).toContainText('Model Training');
    await page.locator('#drawer-close').click();

    // Batch turn off Watermark for ON + unset accounts (acc-0, acc-1)
    await page.locator('#disable-all-watermark').click();
    await page.locator('#action-dialog button.danger').first().click();
    await expect(page.locator('#disable-all-watermark')).toHaveCount(0);
    expect(updates).toEqual([['acc-0', false], ['acc-1', false]]);

    // Toggle back on for acc-0 in drawer
    await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
    const wSection = page.locator('#account-drawer [data-watermark="acc-0"]');
    await expect(wSection.locator('[data-watermark-status]')).toHaveText('Off');
    await wSection.locator('[data-action="toggle-watermark"]').click();
    await page.locator('#action-dialog button.danger').first().click();
    await expect(wSection.locator('[data-watermark-status]')).toHaveText('On');
    expect(updates).toEqual([['acc-0', false], ['acc-1', false], ['acc-0', true]]);
  } finally { await f.close(); }
});

test('Subscription plan grouping, AND filtering, sorting, dynamic title, and zero overflow at 390px/1440px', async ({ page }) => {
  const f = await fixture({
    adminPassword: '',
    accountCount: 4,
    historyFetch: async () => true,
    memoryFetch: async () => false,
    subscriptionFetch: async () => ({ payload: snapshot(2) }),
  });
  const nowIso = new Date().toISOString();
  const q = pct => ({ source: 'official', provider: 'google-robin', status: 'ok', updatedAt: nowIso, usageRows: [{ label: 'Current usage', providerPercent: pct, sourcePath: 'getUsageInfo.3[0].2[0]' }] });
  const sub = (nativeTier, nativePromo = null) => ({ source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier, nativePromo, updatedAt: nowIso });
  f.store.data.accounts[0].label = 'Zulu Ultra';
  f.store.data.accounts[0].subscription = sub(5);
  f.store.data.accounts[0].quota = q(65);
  f.store.data.accounts[1].label = 'Beta Pro';
  f.store.data.accounts[1].subscription = sub(2, 2);
  f.store.data.accounts[1].quota = q(20);
  f.store.data.accounts[2].label = 'Alpha Free';
  f.store.data.accounts[2].subscription = sub(1);
  f.store.data.accounts[2].enabled = false;
  f.store.data.accounts[2].quota = q(90);
  f.store.data.accounts[3].label = 'Gamma Unknown';
  f.store.data.accounts[3].quota = { source: 'unknown', usageRows: [] };
  f.store.save();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.base + '/admin/#accounts');
    await expect(page).toHaveTitle('Accounts · Gemini App2API');
    // Grouped by default in canonical order with no heading inside summary.
    await expect(page.locator('details.plan-group')).toHaveCount(4);
    expect(await page.locator('details.plan-group').evaluateAll(ns => ns.map(n => n.dataset.planGroup))).toEqual(['ultra', 'pro', 'free', 'unknown']);
    expect(await page.locator('details.plan-group > summary h1, details.plan-group > summary h2, details.plan-group > summary h3').count()).toBe(0);
    // Individual collapse + Expand/Collapse all state sync.
    const toggleAll = page.locator('#account-groups-toggle-all');
    await expect(toggleAll).toHaveAttribute('aria-expanded', 'true');
    await page.locator('details[data-plan-group="pro"] > summary').click();
    await expect(toggleAll).toHaveAttribute('aria-expanded', 'false');
    await toggleAll.click();
    await expect(toggleAll).toHaveAttribute('aria-expanded', 'true');
    await toggleAll.click();
    await expect(toggleAll).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('details.plan-group[open]')).toHaveCount(0);
    await toggleAll.click();
    // Plan pill AND composition with Ready quick filter + search.
    await page.locator('#plan-filter-pro').click();
    await expect(page.locator('[data-account-card]')).toHaveCount(1);
    await expect(page.locator('[data-account-card="acc-1"]')).toBeVisible();
    await page.locator('#quick-filter-ready').click();
    await expect(page.locator('#plan-filter-pro')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-account-card="acc-1"]')).toBeVisible();
    await page.locator('#plan-filter-free').click();
    await expect(page.locator('[data-account-card]')).toHaveCount(0);
    await page.locator('#quick-filter-all').click();
    await expect(page.locator('[data-account-card="acc-2"]')).toBeVisible();
    await page.locator('#plan-filter-all').click();
    await page.locator('#account-search').fill('jio');
    await expect(page.locator('[data-account-card]')).toHaveCount(1);
    await expect(page.locator('[data-account-card="acc-1"]')).toBeVisible();
    await page.locator('#account-search').fill('');
    // Flat list + sorting (usage_asc puts unknowns last, name sorts alphabetically).
    await page.locator('#account-group-toggle').click();
    await expect(page.locator('details.plan-group')).toHaveCount(0);
    await page.locator('#account-sort').selectOption('usage_asc');
    expect(await page.locator('[data-account-card]').evaluateAll(ns => ns.map(n => n.dataset.accountCard))).toEqual(['acc-1', 'acc-0', 'acc-2', 'acc-3']);
    await page.locator('#account-sort').selectOption('name');
    expect(await page.locator('[data-account-card]').evaluateAll(ns => ns.map(n => n.dataset.accountCard))).toEqual(['acc-2', 'acc-1', 'acc-3', 'acc-0']);
    // Overflow & title checks at 1440px and 390px, plus route/lang title update.
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.locator('#account-group-toggle').click();
    await expect(page.locator('details.plan-group')).toHaveCount(4);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // Deep link to an account inside a collapsed group expands the group and restores focus cleanly on Escape.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('#plan-group-summary-pro').click();
    await expect(page.locator('details[data-plan-group="pro"]')).not.toHaveAttribute('open', '');
    await page.goto(f.base + '/admin/#accounts?account=acc-1');
    await expect(page.locator('#account-drawer')).toBeVisible();
    await expect(page.locator('details[data-plan-group="pro"]')).toHaveAttribute('open', '');
    await page.keyboard.press('Escape');
    await expect(page.locator('#account-drawer')).toBeHidden();
    expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BODY');
    // P1 regression: subscription change during status scan immediately reconciles active plan filter & grouping.
    await page.locator('#plan-filter-unknown').click();
    await expect(page.locator('[data-account-card="acc-3"]')).toBeVisible();
    await page.locator('#refresh-all').click();
    await expect(page.locator('#plan-filter-pro')).toContainText('(3)');
    await expect(page.locator('[data-account-card]')).toHaveCount(0);
    await page.locator('#plan-filter-all').click();
    await expect(page.locator('details[data-plan-group="pro"] [data-account-card="acc-3"]')).toBeVisible();
    // Route/lang title update.
    await page.locator('[data-route="keys"]').click();
    await expect(page).toHaveTitle('API keys · Gemini App2API');
    await page.locator('#lang-zh-HK').click();
    await expect(page).toHaveTitle('API 金鑰 · Gemini App2API');
  } finally { await f.close(); }
});
