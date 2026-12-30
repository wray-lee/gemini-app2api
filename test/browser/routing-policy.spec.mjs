import { test, expect } from '@playwright/test';
import { fixture, PASSWORD } from '../gateway-fixture.mjs';
test('deployment-excluded account remains visible and signed in, without any provider action', async ({ page }) => {
  const f = await fixture({ routingAccountIds: ['acc-0'] });
  const before = JSON.stringify(f.store.data.accounts[1]); let providerRequests = 0;
  page.on('request', r => { if (r.method() === 'POST' && /\/(?:quota|playground)$/.test(new URL(r.url()).pathname)) providerRequests++; });
  // This read-only policy inspection must not run the opt-out usage scheduler.
  await page.addInitScript(() => localStorage.setItem('gemini_quota_auto', 'false'));
  try {
    await page.goto(f.base + '/admin/'); await page.locator('#admin-password').fill(PASSWORD); await page.locator('#login-submit').click();
    await expect(page.locator('[data-page="accounts"]')).toBeVisible();
    const b = page.locator('[data-account-card="acc-1"]');
    await expect(b).toBeVisible(); await expect(b.locator('[data-routing-excluded]')).toHaveText('Excluded');
    await b.locator('[data-action="open-drawer"]').click();
    const drawer = page.locator('#account-drawer');
    await expect(drawer.locator('.definition')).toContainText('Signed in');
    await expect(drawer.locator('.definition')).toContainText('Excluded by routing policy');
    await expect(drawer.locator('[data-provider-model="gemini-helium"]')).toHaveAttribute('data-provider-state', 'unverified');
    await expect(drawer.locator('[data-provider-model="gemini-helium"] [data-action="test-model"]')).toBeDisabled();
    await page.keyboard.press('Escape');
    await page.locator('#lang-zh-HK').click(); await expect(b.locator('[data-routing-excluded]')).toHaveText('已排除');
    expect(f.seen).toHaveLength(0); expect(providerRequests).toBe(0); expect(JSON.stringify(f.store.data.accounts[1])).toBe(before);
  } finally { await f.close(); }
});
