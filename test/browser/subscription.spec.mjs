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
    await expect(page.locator('[data-status-strip="acc-0"]')).toContainText('Google AI Pro');
    await expect(page.locator('[data-status-strip="acc-0"] .history-chip[data-history-state="on"]')).toContainText('History: On');
    await expect(page.locator('[data-status-strip="acc-2"] .history-chip[data-history-state="off"]')).toContainText('History: Off');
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
    await expect(page.locator('[data-status-strip="acc-2"] .history-chip[data-history-state="on"]')).toContainText('History: On');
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
    await expect(card.locator('[data-model-chip="gemini-carbon"]')).toHaveClass(/unavailable/);
    await expect(card.locator('[data-model-chip="gemini-neon"]')).not.toHaveClass(/unavailable/);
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
    await expect(card.locator('[data-model-chip="gemini-neon"]')).toHaveClass(/ok/);
    await card.locator('[data-action="open-drawer"]').click();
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
    await expect(card.locator('[data-model-chip="gemini-neon"]')).toHaveClass(/unavailable/);
    await expect(card.locator('[data-model-chip="gemini-neon"]')).not.toHaveClass(/\bok\b/);
    await expect(card.locator('[data-model-chip="gemini-carbon"]')).toHaveClass(/unavailable/);
    await expect(card.locator('[data-model-chip="gemini-carbon"]')).toHaveText('carbon');
    await expect(card.locator('[data-model-chip="gemini-helium"]')).toHaveClass(/unavailable/);
    await expect(card.locator('[data-model-chip="gemini-helium"]')).toHaveAttribute('data-plan-excluded', 'true');
    await expect(card.locator('[data-model-chip="gemini-auto"]')).not.toHaveClass(/unavailable/);
    await expect(card.locator('[data-model-chip="gemini-helium-low"]')).toHaveCount(0);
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
    await expect(page.locator('[data-status-strip="acc-0"] .memory-chip')).toHaveAttribute('data-memory-state', 'on');
    await expect(page.locator('[data-status-strip="acc-1"] .memory-chip')).toHaveAttribute('data-memory-state', 'off');
    await page.locator('#disable-all-memory').click();
    await page.locator('#action-dialog button.danger').first().click();
    await expect(page.locator('#memory-panel')).toHaveAttribute('data-memory-risk', 'clear');
    await expect(page.locator('[data-status-strip="acc-0"] .memory-chip')).toHaveAttribute('data-memory-state', 'off');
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
