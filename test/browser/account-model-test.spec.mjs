import { test, expect } from '@playwright/test';
import { fixture, PASSWORD } from '../gateway-fixture.mjs';

test('compact account model buttons send once to the selected account, show OK/Fail and need no confirmation', async ({ page }) => {
  const failure = Object.assign(new Error('Synthetic rejection'), { code: 'NATIVE_PRECONDITION_REQUIRED', status: 502 });
  const f = await fixture({ turns: ['Synthetic OK', failure], routingAccountIds: ['acc-0'] });
  const errors = [], tokens = [];
  // Token-call accounting here is model-test specific, not a usage refresh or auto-cleanup test.
  await page.addInitScript(() => localStorage.setItem('gemini_quota_auto', 'false'));
  page.on('pageerror', error => errors.push(error.message));
  const getToken = f.app.accounts.getValidAccessToken.bind(f.app.accounts);
  f.app.accounts.getValidAccessToken = (id, options) => { tokens.push(id); return getToken(id, options); };
  f.store.data.settings.autoDeleteConversations = false;
  f.store.data.accounts[0].enabled = false; f.store.save();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.base + '/admin/#accounts');
    await page.locator('#admin-password').fill(PASSWORD); await page.locator('#login-submit').click();
    const card = page.locator('[data-account-card="acc-0"]');
    await expect(card).toBeVisible();
    await expect(page.locator('textarea')).toHaveCount(0);
    await card.locator('[data-action="open-drawer"]').click();
    const drawer = page.locator('#account-drawer');
    await expect(drawer).toBeVisible();
    const row = model => drawer.locator(`[data-provider-model="${model}"]`);
    await row('gemini-helium').locator('[data-action="test-model"]').click();
    await expect(row('gemini-helium').locator('[data-model-test-result]')).toHaveText('OK');
    await expect(row('gemini-helium').locator('[data-model-test-result]')).toHaveClass(/\bok\b/);
    await expect(page.locator('#action-dialog')).not.toBeVisible();
    expect(f.seen).toHaveLength(1); expect(f.seen[0].modeCategory).toBe(1);
    expect(tokens).toEqual(['acc-0']); expect(f.store.data.accounts[0].enabled).toBe(false);
    await row('gemini-neon').locator('[data-action="test-model"]').click();
    await expect(row('gemini-neon').locator('[data-model-test-result]')).toHaveText('Fail');
    await expect(row('gemini-neon').locator('[data-model-test-result]')).toHaveClass(/\bfail\b/);
    expect(tokens).toEqual(['acc-0', 'acc-0']); expect(f.seen).toHaveLength(2);
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(card.locator('[data-stat="successes"]')).toContainText('1');
    await expect(card.locator('[data-stat="failures"]')).toContainText('1');
    await page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]').click();
    await expect(drawer.locator('[data-provider-model="gemini-helium"] [data-action="test-model"]')).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    expect((await f.admin('accounts/acc-1/test', { method: 'POST', body: { model: 'gemini-helium' } })).status).toBe(403);
    expect((await f.request('/admin/api/accounts/acc-0/test', { method: 'POST', body: { model: 'gemini-helium' } })).status).toBe(403);
    expect(tokens).toEqual(['acc-0', 'acc-0']);
    await card.locator('[data-action="toggle-account"]').click();
    await expect.poll(() => f.store.data.accounts[0].enabled).toBe(true);
    await expect(page.locator('#action-dialog')).not.toBeVisible();
    await expect(card.locator('[data-action="toggle-account"]')).toHaveText('Disable');
    await expect(card).toBeVisible();
    expect((await card.boundingBox()).height).toBeLessThan(220);
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});
