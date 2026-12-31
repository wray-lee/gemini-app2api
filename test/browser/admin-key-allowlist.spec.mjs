import { test, expect } from '@playwright/test';
import { fixture, PASSWORD } from '../gateway-fixture.mjs';

test('Admin Keys UI creates, edits, blocks ([]), and resets per-key account allowlists', async ({ page }) => {
  const f = await fixture({ accountCount: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    // 0. From #accounts landing page Quick Connect, + New key unlocks Account access & clears whitespace customValidity
    await page.addInitScript(() => localStorage.setItem('gemini_quota_auto', 'false'));
    await page.goto(f.base + '/admin/#accounts');
    await page.locator('#admin-password').fill(PASSWORD);
    await page.locator('#login-submit').click();
    await expect(page.locator('[data-page="accounts"]')).toBeVisible();
    await page.getByRole('button', { name: 'New key' }).click();
    await expect(page.locator('#key-access')).toBeEnabled();
    await page.locator('#dialog-label').fill('   ');
    await page.locator('#dialog-confirm').click();
    await expect(page.locator('#action-dialog')).toBeVisible();
    await page.locator('#dialog-label').fill('Quick Connect Key');
    await page.locator('#dialog-confirm').click();
    await expect(page.locator('#created-key-secret')).toBeVisible();
    await page.locator('#dialog-cancel').click();
    await page.goto(f.base + '/admin/#keys');
    await expect(page.locator('[data-page="keys"]')).toBeVisible();

    // 1. Create key restricted to acc-1
    await page.locator('#create-key').click();
    await page.locator('#dialog-label').fill('Scoped Key');
    await page.locator('#key-access-selected').check();
    await expect(page.locator('#key-access-empty-warning')).toBeVisible();
    await page.locator('[data-key-account="acc-1"]').check();
    await expect(page.locator('#key-access-empty-warning')).toBeHidden();
    await page.locator('#dialog-confirm').click();
    await expect(page.locator('#created-key-secret')).toBeVisible();
    await page.locator('#dialog-cancel').click();

    const created = f.store.listKeys().find((k) => k.label === 'Scoped Key');
    assertKeyAccess: {
      await expect(page.locator(`[data-key-access="${created.id}"]`)).toContainText('Fixture 1');
      expect(created.allowedAccountIds).toEqual(['acc-1']);
    }

    // 2. Edit key to empty allowlist [] -> shows Blocked badge
    await page.locator(`[data-action="edit-key"][data-id="${created.id}"]`).click();
    await expect(page.locator('#key-access-selected')).toBeChecked();
    await page.locator('[data-key-account="acc-1"]').uncheck();
    await expect(page.locator('#key-access-empty-warning')).toBeVisible();
    await page.locator('#dialog-confirm').click();
    await expect(page.locator(`[data-key-access="${created.id}"]`)).toContainText('Blocked: no accounts allowed');
    expect(f.store.listKeys().find((k) => k.id === created.id).allowedAccountIds).toEqual([]);

    // 3. Edit key back to All accounts (null)
    await page.locator(`[data-action="edit-key"][data-id="${created.id}"]`).click();
    await page.locator('#key-access-all').check();
    await page.locator('#dialog-confirm').click();
    await expect(page.locator(`[data-key-access="${created.id}"]`)).toHaveText('All accounts');
    expect(f.store.listKeys().find((k) => k.id === created.id).allowedAccountIds).toBeNull();
    expect(errors).toEqual([]);
  } finally {
    await f.close();
  }
});

test('Demo mode renders per-key allowlist badges and edit dialog with zero overflow at 390px and 1440px', async ({ page }) => {
  const f = await fixture();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(f.base + '/admin/?demo=1#keys');
      await expect(page.locator('[data-page="keys"]')).toBeVisible();
      await expect(page.locator('[data-key-access="key_demo_client"]')).toHaveText('All accounts');
      await expect(page.locator('[data-key-access="key_demo_automation"]')).toContainText('Secondary workspace');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.locator('#lang-zh-HK').click();
    await expect(page.locator('[data-key-access="key_demo_client"]')).toHaveText('所有帳戶');
    await page.locator('[data-action="edit-key"][data-id="key_demo_automation"]').click();
    await expect(page.locator('#key-access')).toBeVisible();
    await page.locator('#dialog-cancel').click();
    expect(errors).toEqual([]);
  } finally {
    await f.close();
  }
});
