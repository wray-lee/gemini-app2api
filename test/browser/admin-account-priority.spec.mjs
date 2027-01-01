import { test, expect } from '@playwright/test';
import { fixture, PASSWORD } from '../gateway-fixture.mjs';

test('Admin Accounts drawer validates, saves, sorts, and resets per-account routing priority', async ({ page }) => {
  const f = await fixture({ accountCount: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() => localStorage.setItem('gemini_quota_auto', 'false'));
    await page.goto(f.base + '/admin/#accounts');
    await page.locator('#admin-password').fill(PASSWORD);
    await page.locator('#login-submit').click();
    await expect(page.locator('[data-page="accounts"]')).toBeVisible();

    // Default priority 0 renders no priority pill on cards.
    await expect(page.locator('[data-account-card="acc-0"] [data-priority-pill]')).toHaveCount(0);
    await expect(page.locator('[data-account-card="acc-1"] [data-priority-pill]')).toHaveCount(0);

    // Open acc-0 drawer and test client validation for out-of-range priority.
    await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
    await expect(page.locator('#account-priority-input')).toHaveValue('0');
    await page.locator('#account-priority-input').fill('150');
    await page.locator('#account-priority-save').click();
    await expect(page.locator('#account-priority-input')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#account-priority-error')).toBeVisible();
    expect(Object.hasOwn(f.store.data.accounts[0], 'priority')).toBe(false);

    // Clicking preset updates input without auto-submitting; Save persists.
    await page.locator('[data-priority-preset="10"]').click();
    await expect(page.locator('#account-priority-input')).toHaveValue('10');
    await expect(page.locator('#account-priority-error')).toBeHidden();
    expect(Object.hasOwn(f.store.data.accounts[0], 'priority')).toBe(false);
    await page.locator('#account-priority-save').click();
    await expect(page.locator('[data-account-card="acc-0"] [data-priority-pill]')).toHaveText('↑ +10');
    expect(f.store.data.accounts[0].priority).toBe(10);

    // Close drawer, set acc-1 to custom higher priority (+25 with leading +), close drawer, and reload.
    await page.locator('#drawer-close').click();
    await page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]').click();
    await expect(page.locator('#account-priority-input')).not.toHaveAttribute('inputmode', 'numeric');
    await page.locator('#account-priority-input').fill('+25');
    await page.locator('#account-priority-save').click();
    await expect(page.locator('[data-account-card="acc-1"] [data-priority-pill]')).toHaveText('↑ +25');
    await expect(page.locator('#account-priority-save')).toBeFocused();
    expect(f.store.data.accounts[1].priority).toBe(25);
    await page.locator('#drawer-close').click();

    // Reload confirms persistence and priority_desc sort reorders acc-1 (+25) before acc-0 (+10).
    await page.reload();
    await expect(page.locator('[data-account-card="acc-0"] [data-priority-pill]')).toHaveText('↑ +10');
    await expect(page.locator('[data-account-card="acc-1"] [data-priority-pill]')).toHaveText('↑ +25');
    await page.locator('#account-sort').selectOption('priority_desc');
    const cardIds = await page.locator('[data-account-card]').evaluateAll((nodes) => nodes.map((n) => n.dataset.accountCard));
    expect(cardIds).toEqual(['acc-1', 'acc-0']);

    // Reset acc-0 back to 0 -> pill disappears.
    await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
    await page.locator('[data-priority-preset="0"]').click();
    await page.locator('#account-priority-save').click();
    await expect(page.locator('[data-account-card="acc-0"] [data-priority-pill]')).toHaveCount(0);
    expect(Object.hasOwn(f.store.data.accounts[0], 'priority')).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await f.close();
  }
});

test('Demo mode shows backup priority badge, edits priority, and has zero overflow at 390px and 1440px', async ({ page }) => {
  const f = await fixture();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(f.base + '/admin/?demo=1#accounts');
      await expect(page.locator('[data-page="accounts"]')).toBeVisible();
      await expect(page.locator('[data-account-card="acct_primary"] [data-priority-pill]')).toHaveCount(0);
      await expect(page.locator('[data-account-card="acct_reserve"] [data-priority-pill]')).toHaveText('↓ -10');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.locator('[data-account-card="acct_reserve"] [data-action="open-drawer"]').click();
      await expect(page.locator('#account-priority-input')).toHaveValue('-10');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.locator('#drawer-close').click();
    }
    await page.locator('#lang-zh-HK').click();
    await page.locator('[data-account-card="acct_reserve"] [data-action="open-drawer"]').click();
    await expect(page.locator('#account-priority-heading')).toContainText('路由優先級');
    await page.locator('[data-priority-preset="10"]').click();
    await page.locator('#account-priority-save').click();
    await expect(page.locator('[data-account-card="acct_reserve"] [data-priority-pill]')).toHaveText('↑ +10');
    expect(errors).toEqual([]);
  } finally {
    await f.close();
  }
});
