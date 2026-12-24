import { test, expect } from "@playwright/test";
import {
  installAdminFixtures,
  login,
  route,
  makeQuota,
  createGate,
  PASSWORD,
} from "./admin-spec-helpers.mjs";

const state = installAdminFixtures(test);

test("real admin login, copyable key vault, revoke, cookie isolation and logout", async ({
  page,
  context,
}) => {
  const f = state.f;
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(f.base + "/admin/");
  await page.locator("#admin-password").fill("wrong-password");
  await page.locator("#login-submit").click();
  await expect(page.locator("#login-error")).toBeVisible();
  await page.locator("#admin-password").fill(PASSWORD);
  await page.locator("#login-submit").click();
  await expect(page.locator('[data-page="accounts"]')).toBeVisible();
  const cookies = await context.cookies();
  expect(cookies.find((c) => c.path === "/admin")).toMatchObject({
    httpOnly: true,
    sameSite: "Strict",
  });
  await route(page, "keys");
  await page.locator("#create-key").click();
  await page.locator("#dialog-label").fill("Browser client");
  await page.locator("#dialog-confirm").click();
  await expect(page.locator("#created-key-secret")).toBeVisible();
  await expect(page.locator("#action-dialog #dialog-toast")).toBeVisible();
  await expect(page.locator("#action-dialog #dialog-toast")).toHaveAttribute("role", "status");
  await expect(page.locator("#toast")).toBeHidden();
  await page.locator("#copy-created-key").click();
  await expect(page.locator("#action-dialog #dialog-toast")).toContainText("Copied to clipboard.");
  const key = await page.locator("#created-key-secret").textContent();
  expect(
    (await fetch(f.base + "/v1/models", { headers: { Authorization: "Bearer " + key } })).status,
  ).toBe(200);
  await page.locator("#dialog-cancel").click();
  await expect(page.locator("#created-key-secret")).toHaveCount(0);
  expect(
    JSON.stringify(await page.evaluate(() => ({ ...localStorage, ...sessionStorage }))),
  ).not.toContain(key);
  const record = f.store.listKeys().find((k) => k.label === "Browser client");
  await expect(page.locator('[data-page="keys"]')).not.toContainText(record.id);
  await expect(page.locator('[data-page="keys"]')).not.toContainText("Key ID");
  await expect(page.locator(`[data-key-preview="${record.id}"]`)).toHaveText(record.preview);
  await page.locator(`[data-action="copy-key"][data-id="${record.id}"]`).click();
  await expect(page.locator("#toast")).toContainText("API key copied to clipboard.");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(key);
  await page.locator(`[data-action="reveal-key"][data-id="${record.id}"]`).click();
  await expect(page.locator(`[data-key-preview="${record.id}"]`)).toHaveText(key);
  await page.locator(`[data-action="reveal-key"][data-id="${record.id}"]`).click();
  await expect(page.locator(`[data-key-preview="${record.id}"]`)).toHaveText(record.preview);
  expect(
    JSON.stringify(await page.evaluate(() => ({ ...localStorage, ...sessionStorage }))),
  ).not.toContain(key);
  const revoke = page.locator(`[data-action="revoke-key"][data-id="${record.id}"]`);
  await revoke.click();
  await page.keyboard.press("Escape");
  expect(
    (await fetch(f.base + "/v1/models", { headers: { Authorization: "Bearer " + key } })).status,
  ).toBe(200);
  await revoke.click();
  await page.locator("#dialog-confirm").click();
  await expect(revoke).toHaveCount(0);
  await expect(page.getByRole("cell", { name: "Browser client", exact: true })).toHaveCount(0);
  const listed = (await (await page.request.get(f.base + "/admin/api/keys")).json()).keys;
  expect(listed.some((k) => k.id === record.id)).toBe(false);
  expect(listed.every((k) => !k.revokedAt && !("hash" in k) && !("key" in k))).toBe(true);
  await page.reload();
  await expect(page.locator('[data-page="keys"]')).toHaveAttribute("aria-busy", "false");
  await expect(page.getByRole("cell", { name: "Browser client", exact: true })).toHaveCount(0);
  expect(
    (await fetch(f.base + "/v1/models", { headers: { Authorization: "Bearer " + f.key.key } })).status,
  ).toBe(200);
  expect(
    (await fetch(f.base + "/v1/models", { headers: { Authorization: "Bearer " + key } })).status,
  ).toBe(401);
  await page.locator("#logout").click();
  await page.locator("#dialog-confirm").click();
  await expect(page.locator("#login-form")).toBeVisible();
  expect((await page.request.get(f.base + "/admin/api/overview")).status()).toBe(401);
});

test("account confirmation/cancel/removal, unknown quota, settings and sanitized diagnostics", async ({
  page,
}) => {
  const f = state.f;
  await login(page, f);
  await route(page, "accounts");
  await expect(page.locator("main")).toContainText("Unknown");
  const toggle = page.locator('[data-action="toggle-account"][data-id="acc-0"]');
  await toggle.click();
  await expect(toggle).toHaveText("Enable");
  expect(f.store.data.accounts[0].enabled).toBe(false);
  await toggle.click();
  await expect(toggle).toHaveText("Disable");
  expect(f.store.data.accounts[0].enabled).toBe(true);
  await page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]').click();
  await expect(page.locator("#account-drawer")).toBeVisible();
  await page.locator('#account-drawer [data-action="remove-account"][data-id="acc-1"]').click();
  await expect(page.locator("#action-dialog")).toContainText("does NOT revoke");
  await page.locator("#dialog-cancel").click();
  expect(f.store.data.accounts).toHaveLength(2);
  await expect(page.locator("#account-drawer")).toBeVisible();
  await page.locator('#account-drawer [data-action="remove-account"][data-id="acc-1"]').click();
  await page.locator("#dialog-confirm").click();
  await expect(page.locator('[data-account-card="acc-1"]')).toHaveCount(0);
  await expect(page.locator("#account-drawer")).toBeHidden();
  await expect(page).toHaveURL(/#accounts$/);
  expect(await page.evaluate(() => document.getElementById("app").inert)).toBe(false);
  await expect(page.locator("#account-search")).toBeFocused();
  f.store.data.profile = null;
  const profilePopup = page.waitForEvent("popup");
  await page.locator("#add-account").click();
  const unavailablePopup = await profilePopup;
  await expect(page.locator("#oauth-error")).toContainText("OAuth client profile");
  await expect.poll(() => unavailablePopup.isClosed()).toBe(true);
  await expect(page.locator("#dialog-label")).toHaveCount(0);
  await page.locator("#dialog-cancel").click();
  await route(page, "settings");
  await expect(page.locator("#setting-continuation")).toContainText("unsupported");
  await expect(page.locator("#setting-continuation input")).toHaveCount(0);
  await page.locator("#setting-timeoutMs").fill("92000");
  await page.locator("#save-settings").click();
  await expect(page.locator("#settings-feedback")).toBeVisible();
  await expect(page.locator("#settings-feedback")).toBeFocused();
  expect(f.store.settings().timeoutMs).toBe(92000);
  await page.locator("#setting-maxConcurrent").fill("99999");
  await page.locator("#save-settings").click();
  await expect(page.locator("#settings-feedback")).toHaveAttribute("role", "alert");
  await page.locator("#discard-settings").click();
  await expect(page.locator("#setting-timeoutMs")).toBeFocused();
  await page.locator("#setting-outboundUserAgent").fill("InternalClient/2.0 (PRIVATE_CANARY)");
  await page.locator("#save-settings").click();
  await expect(page.locator("#settings-feedback")).toBeVisible();
  await page.locator("#advanced > summary").click();
  // Cold one-click Copy redacted bug report (before Load diagnostics): auto-loads, strips UA canary & restores focus
  await page.evaluate(() => {
    window.__copiedDiagReport = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        write: async (items) => {
          const blob = await items[0].getType("text/plain");
          window.__copiedDiagReport = await blob.text();
        },
        writeText: async (v) => { window.__copiedDiagReport = v; },
      },
    });
  });
  await page.locator("#copy-bug-report").click();
  await expect(page.locator("#diagnostics-output")).toBeVisible();
  await expect(page.locator("#copy-bug-report")).toBeFocused();
  const output = await page.locator("#diagnostics-output").textContent();
  expect(output).not.toMatch(/synthetic-refresh|synthetic-access|clientSecret|password|Fixture|PRIVATE_CANARY/);
  const bugReport = await page.evaluate(() => window.__copiedDiagReport);
  expect(bugReport).toContain("### Gateway Diagnostics (Redacted)");
  expect(bugReport).toContain('"outboundUserAgentConfigured": true');
  expect(bugReport).not.toMatch(/synthetic-refresh|synthetic-access|clientSecret|password|Fixture|PRIVATE_CANARY/);
  expect(f.seen.length).toBe(0);
});

test("delayed key copy never leaks across logout, bulk refresh syncs focused drawer and attention filter, and drawer restores opener focus", async ({
  page,
}) => {
  const f = state.f;
  await login(page, f);
  await route(page, "keys");
  await page.locator("#create-key").click();
  await page.locator("#dialog-label").fill("Delayed copy client");
  await page.locator("#dialog-confirm").click();
  await expect(page.locator("#created-key-secret")).toBeVisible();
  const key = await page.locator("#created-key-secret").textContent();
  await page.locator("#dialog-cancel").click();
  const record = f.store.listKeys().find((k) => k.label === "Delayed copy client");

  await page.evaluate(() => {
    window.__writeTextCalls = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        write: async () => { throw new Error("Clipboard write blocked"); },
        writeText: async (value) => {
          window.__writeTextCalls.push(value);
          throw new Error("Clipboard writeText blocked");
        },
      },
    });
  });

  const logoutReveal = createGate();
  await page.route("**/admin/api/keys/*/reveal", async (r) => {
    if (r.request().method() !== "POST") return r.continue();
    logoutReveal.markSeen();
    await logoutReveal.gate;
    await r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id: record.id, label: record.label, key }),
    });
  });

  await page.locator(`[data-action="copy-key"][data-id="${record.id}"]`).click();
  await logoutReveal.seen;
  await page.locator("#logout").click();
  await page.locator("#dialog-confirm").click();
  await expect(page.locator("#login-form")).toBeVisible();
  logoutReveal.release();
  await page.waitForTimeout(150);
  expect(await page.evaluate(() => window.__writeTextCalls.length)).toBe(0);
  expect(await page.locator("#action-dialog").evaluate((n) => n.open)).toBe(false);
  await expect(page.locator(".key-fallback-secret")).toHaveCount(0);
  expect(await page.evaluate((secret) => document.body.textContent.includes(secret), key)).toBe(false);
  await page.unroute("**/admin/api/keys/*/reveal");

  await page.locator("#admin-password").fill(PASSWORD);
  await page.locator("#login-submit").click();
  await expect(page.locator('[data-page="keys"]')).toBeVisible();

  for (const action of ["copy-key", "reveal-key"]) {
    const routeReveal = createGate();
    await page.route("**/admin/api/keys/*/reveal", async (r) => {
      if (r.request().method() !== "POST") return r.continue();
      routeReveal.markSeen();
      await routeReveal.gate;
      await r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ id: record.id, label: record.label, key }),
      });
    });
    await page.locator(`[data-action="${action}"][data-id="${record.id}"]`).click();
    await routeReveal.seen;
    await route(page, "accounts");
    await route(page, "keys");
    routeReveal.release();
    await page.waitForTimeout(150);
    expect(await page.evaluate(() => window.__writeTextCalls.length)).toBe(0);
    expect(await page.locator("#action-dialog").evaluate((n) => n.open)).toBe(false);
    await expect(page.locator(".key-fallback-secret")).toHaveCount(0);
    expect(await page.evaluate((secret) => document.body.textContent.includes(secret), key)).toBe(false);
    await page.unroute("**/admin/api/keys/*/reveal");
  }
  await route(page, "accounts");

  const opener = page.locator('[data-action="open-drawer"][data-id="acc-0"]');
  await opener.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#account-drawer")).toBeVisible();
  expect(await page.locator("#app").evaluate((n) => n.inert)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();
  expect(await page.locator("#app").evaluate((n) => n.inert)).toBe(false);
  await expect(opener).toBeFocused();

  await page.locator("#lang-zh-HK").click();
  await opener.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#account-drawer")).toContainText("請求 · ");
  await expect(page.locator("#account-drawer")).toContainText("錯誤 · ");
  await expect(page.locator("#account-drawer")).toContainText("執行中");
  await expect(page.locator("#account-drawer")).not.toContainText("reqs");
  await expect(page.locator("#account-drawer")).not.toContainText("in flight");
  await expect(page.locator('[data-account-card="acc-0"] .m-chip').first()).toHaveAttribute("title", /未驗證/);
  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();
  await expect(opener).toBeFocused();
  await page.locator("#lang-en").click();

  await page.locator("#quick-filter-attention").click();
  await expect(page.locator("#quick-filter-attention")).toHaveText("Attention (0)");
  await expect(page.locator("[data-account-card]")).toHaveCount(0);

  let mode = "one_fail";
  const clearAttn = createGate();
  const poll = createGate();
  await page.route("**/admin/api/accounts/quota-refresh", async (r) => {
    if (r.request().method() !== "POST") return r.continue();
    if (mode === "one_fail") {
      return r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          job: {
            id: "job-one-fail",
            status: "completed",
            total: 2,
            completed: 2,
            updated: 1,
            missing: 0,
            failed: 1,
            skipped: 0,
            results: [
              { accountId: "acc-0", status: "updated", quota: makeQuota(42, 50) },
              { accountId: "acc-1", status: "failed", reason: "QUOTA_TIMEOUT" },
            ],
          },
          reused: false,
        }),
      });
    }
    const id = mode === "clear_attn" ? "job-clear-attn" : "job-drawer-sync";
    return r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        job: {
          id,
          status: "running",
          total: 2,
          completed: 0,
          updated: 0,
          missing: 0,
          failed: 0,
          skipped: 0,
          results: [
            { accountId: "acc-0", status: "queued" },
            { accountId: "acc-1", status: "queued" },
          ],
        },
        reused: false,
      }),
    });
  });
  await page.route("**/admin/api/accounts/quota-refresh/job-clear-attn", async (r) => {
    clearAttn.markSeen();
    await clearAttn.gate;
    await r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        job: {
          id: "job-clear-attn",
          status: "completed",
          total: 2,
          completed: 2,
          updated: 2,
          missing: 0,
          failed: 0,
          skipped: 0,
          results: [
            { accountId: "acc-0", status: "updated", quota: makeQuota(42, 50) },
            { accountId: "acc-1", status: "updated", quota: makeQuota(20, 40) },
          ],
        },
      }),
    });
  });
  await page.route("**/admin/api/accounts/quota-refresh/job-drawer-sync", async (r) => {
    poll.markSeen();
    await poll.gate;
    await r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        job: {
          id: "job-drawer-sync",
          status: "completed",
          total: 2,
          completed: 2,
          updated: 2,
          missing: 0,
          failed: 0,
          skipped: 0,
          results: [
            { accountId: "acc-0", status: "updated", quota: makeQuota(64, 50) },
            { accountId: "acc-1", status: "updated", quota: makeQuota(20, 40) },
          ],
        },
      }),
    });
  });

  await page.locator("#refresh-all").click();
  await expect(page.locator("#quick-filter-attention")).toHaveText("Attention (1)");
  await expect(page.locator("[data-account-card]")).toHaveCount(1);
  await expect(page.locator('[data-account-card="acc-1"]')).toBeVisible();

  mode = "clear_attn";
  await page.locator("#refresh-all").click();
  const attnInspect = page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]');
  await attnInspect.focus();
  await expect(attnInspect).toBeFocused();
  await clearAttn.seen;
  clearAttn.release();
  await expect(page.locator("#quick-filter-attention")).toHaveText("Attention (0)");
  await expect(page.locator("[data-account-card]")).toHaveCount(0);
  await expect(page.locator("#quick-filter-attention")).toBeFocused();

  mode = "async_drawer";
  await page.locator("#quick-filter-all").click();
  await expect(page.locator("[data-account-card]")).toHaveCount(2);
  await page.locator("#refresh-all").click();
  await opener.click();
  const drawerRefresh = page.locator('#account-drawer [data-action="refresh-quota"][data-id="acc-0"]');
  await drawerRefresh.focus();
  await expect(drawerRefresh).toBeFocused();
  await poll.seen;
  poll.release();

  await expect(page.locator('#account-drawer .account-quota[data-quota="acc-0"]')).toContainText("64%");
  await expect(page.locator('#account-drawer .account-quota[data-quota="acc-0"]')).toContainText("Usage updated");
  await expect(page.locator('[data-account-card="acc-0"] [data-daily-quota="acc-0"] [data-slot="current"]')).toContainText("64% used");
  await expect(page.locator("#pool-pulse")).toContainText("42%");
  await expect(drawerRefresh).toBeFocused();
  expect(f.seen).toHaveLength(0);
});

test("Prefix cache page shows live per-account counts, clears single account and all with confirmation, links Google Gemini Activity auto-delete, and renders cleanly across languages", async ({ page, context }) => {
  const f = state.f;
  await context.route("https://**", (r) => r.abort());
  const pcState = {
    enabled: true,
    entries: 5,
    available: 4,
    leased: 1,
    maxEntries: 128,
    maxEntriesPerOwner: 8,
    idleTtlMs: 1500000,
    maxAgeMs: 3600000,
    maxTurnsPerConversation: 64,
    hits: 21,
    misses: 7,
    seeds: 7,
    fallbacks: 0,
    bypasses: 2,
    evictions: 1,
    savedWireBytes: 262144,
    commitRejections: {},
    accounts: [
      { accountId: "acc-0", entries: 3, available: 2, leased: 1, turns: 12 },
      { accountId: "acc-1", entries: 2, available: 2, leased: 0, turns: 5 },
    ],
  };
  const clearCalls = [];
  await page.route("**/admin/api/prefix-cache", (r) => r.fulfill({ status: 200, json: pcState }));
  await page.route("**/admin/api/prefix-cache/clear", async (r) => {
    const body = r.request().postDataJSON();
    clearCalls.push({ body, csrf: r.request().headers()["x-csrf-token"] || "" });
    if (body.scope === "account") {
      const target = pcState.accounts.find((a) => a.accountId === body.accountId);
      const cleared = target ? target.entries : 0;
      if (target) {
        target.entries = 0;
        target.available = 0;
        target.leased = 0;
        target.turns = 0;
      }
      pcState.entries = pcState.accounts.reduce((s, a) => s + a.entries, 0);
      pcState.available = pcState.accounts.reduce((s, a) => s + a.available, 0);
      pcState.leased = pcState.accounts.reduce((s, a) => s + a.leased, 0);
      return r.fulfill({ status: 200, json: { ok: true, scope: "account", accountId: body.accountId, cleared, prefixCache: pcState } });
    }
    const cleared = pcState.entries;
    pcState.entries = 0;
    pcState.available = 0;
    pcState.leased = 0;
    pcState.accounts.forEach((a) => { a.entries = 0; a.available = 0; a.leased = 0; a.turns = 0; });
    return r.fulfill({ status: 200, json: { ok: true, scope: "all", cleared, prefixCache: pcState } });
  });

  await login(page, f);
  await page.locator("#shortcut-prefix-cache").click();
  await expect(page.locator('[data-page="prefix-cache"]')).toBeVisible();
  await expect(page.locator("#prefix-cache-metrics")).toContainText("5 / 128");
  await expect(page.locator('[data-prefix-cache-entries="acc-0"]')).toHaveText("3");
  await expect(page.locator('[data-prefix-cache-entries="acc-1"]')).toHaveText("2");

  // External link to Google Gemini Activity for auto-delete expiry.
  const activityLink = page.locator("#prefix-cache-google-activity-link");
  await expect(activityLink).toHaveAttribute("href", "https://myactivity.google.com/product/gemini");
  await expect(activityLink).toHaveAttribute("target", "_blank");
  await expect(activityLink).toHaveAttribute("rel", "noopener noreferrer");

  // Clear single account (acc-0) with confirmation dialog.
  await page.locator('[data-action="clear-prefix-cache-account"][data-id="acc-0"]').click();
  await expect(page.locator("#action-dialog")).toBeVisible();
  await page.locator("#dialog-confirm").click();
  await expect(page.locator("#action-dialog")).toBeHidden();
  expect(clearCalls[0].body).toEqual({ scope: "account", accountId: "acc-0" });
  expect(clearCalls[0].csrf).toBeTruthy();
  await expect(page.locator('[data-prefix-cache-entries="acc-0"]')).toHaveText("0");
  await expect(page.locator('[data-prefix-cache-entries="acc-1"]')).toHaveText("2");
  await expect(page.locator("#prefix-cache-metrics")).toContainText("2 / 128");
  await expect(page.locator('[data-action="clear-prefix-cache-account"][data-id="acc-0"]')).toBeDisabled();

  // Clear all remaining handles.
  await page.locator("#prefix-cache-clear-all").click();
  await expect(page.locator("#action-dialog")).toBeVisible();
  await page.locator("#dialog-confirm").click();
  await expect(page.locator("#action-dialog")).toBeHidden();
  expect(clearCalls[1].body).toEqual({ scope: "all" });
  await expect(page.locator('[data-prefix-cache-entries="acc-1"]')).toHaveText("0");
  await expect(page.locator("#prefix-cache-clear-all")).toBeDisabled();

  // Trilingual & forbidden-word & zero-overflow check (dark + light, desktop + mobile).
  const forbidden = /\bCached\b|\bStale\b|Google reported|Google 回報|快取|過時/i;
  for (const langBtn of ["#lang-zh-HK", "#lang-zh-CN", "#lang-en"]) {
    await page.locator(langBtn).click();
    await expect(page.locator("body")).not.toContainText(forbidden);
  }
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 860 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.locator("#theme-toggle").click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Settings link navigates back to #prefix-cache.
  await page.locator('[data-route="settings"]').click();
  await expect(page.locator("#settings-prefix-cache-link")).toBeVisible();
  await page.locator("#settings-prefix-cache-link").click();
  await expect(page.locator('[data-page="prefix-cache"]')).toBeVisible();
});
