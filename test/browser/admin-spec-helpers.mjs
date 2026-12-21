import { expect } from "@playwright/test";
import { fixture, PASSWORD } from "../gateway-fixture.mjs";

export { PASSWORD };

/**
 * Registers Playwright beforeEach/afterEach hooks for admin UI browser tests.
 * Returns a mutable state holder `{ f, errors }` populated per test.
 */
export function installAdminFixtures(test) {
  const state = { f: null, errors: [] };
  test.beforeEach(async ({ page, context }) => {
    // Legacy explicit-action safety tests opt out; daily-admin.spec proves default auto.
    await context.addInitScript(() => localStorage.setItem("gemini_quota_auto", "false"));
    // Fulfill the first popup navigation locally: never connect to Google or inspect its pages.
    await context.route("https://accounts.google.com/**", (r) => r.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><title>Synthetic OAuth fixture</title><p>Synthetic sign-in window. No Google connection.</p>",
    }));
    state.f = await fixture();
    state.errors = [];
    page.on("pageerror", (e) => state.errors.push(e.message));
  });
  test.afterEach(async () => {
    await state.f?.close();
    expect(state.errors).toEqual([]);
  });
  return state;
}

/**
 * Signs into the admin UI using the fixture password and waits for the accounts page.
 */
export async function login(page, f) {
  await page.goto(f.base + "/admin");
  await expect(page).toHaveURL(/\/admin\/$/);
  await page.locator("#admin-password").fill(PASSWORD);
  await page.locator("#login-submit").click();
  await expect(page.locator('[data-page="accounts"]')).toBeVisible();
}

/**
 * Navigates to an admin hash route and waits for the page to finish loading.
 */
export async function route(page, name) {
  await page.evaluate((target) => { location.hash = target; }, name);
  await expect(page.locator(`[data-page="${name}"]`)).toBeVisible();
  await expect(page.locator("[data-page]")).toHaveAttribute("aria-busy", "false");
}

/**
 * Installs a synthetic OAuth provider stub on the fixture's accounts manager.
 */
export function syntheticOAuth(f) {
  let complete, rejectLogin;
  f.app.accounts.identify = async () => ({
    email: "synthetic@example.invalid",
    subject: "synthetic-subject",
  });
  f.app.accounts.login = async () => ({
    authorizationUrl: "https://accounts.google.com/o/oauth2/auth?synthetic=1",
    done: new Promise((resolve, reject) => { complete = resolve; rejectLogin = reject; }),
    close() { rejectLogin(Error("synthetic cancellation")); },
  });
  return {
    complete: () => complete({
      accessToken: "synthetic-new-access",
      refreshToken: "synthetic-new-refresh",
      expiresInSeconds: 3600,
      email: "synthetic@example.invalid",
      subject: "synthetic-subject",
    }),
    fail: () => rejectLogin(Object.assign(Error("synthetic failed sign-in"), { code: "OAUTH_REJECTED" })),
  };
}

/**
 * Triggers one-click OAuth sign-in from the accounts page and asserts popup/dialog invariants.
 */
export async function oneClickOAuth(page, f) {
  await page.evaluate(() => {
    const original = window.open;
    window.open = function (...args) {
      window.__signInOpenArgs = args;
      return Reflect.apply(original, this, args);
    };
  });
  const popupPromise = page.waitForEvent("popup");
  const begin = page.waitForRequest(
    (r) => r.url() === f.base + "/admin/api/accounts/login" && r.method() === "POST",
  );
  await page.locator("#add-account").click();
  const popup = await popupPromise;
  expect(await page.evaluate(() => window.__signInOpenArgs)).toEqual(["about:blank", "_blank"]);
  expect(page.context().pages()).toContain(popup);
  expect((await begin).postDataJSON()).toEqual({ acceptTerms: false });
  await expect(popup).toHaveURL(/^https:\/\/accounts\.google\.com\//);
  await expect(page.locator("#oauth-waiting")).toBeVisible();
  await expect(page.locator("#dialog-label")).toHaveCount(0);
  await expect(page.locator("#dialog-confirm")).toHaveCount(0);
  await expect(page.locator("#oauth-open")).toHaveCount(0);
  return popup;
}

/**
 * Builds a synthetic official quota payload for browser tests.
 */
export function makeQuota(currentPct, weeklyPct = 50) {
  return {
    source: "official",
    provider: "google-robin",
    status: "ok",
    updatedAt: "2026-11-14T04:00:00.000Z",
    usageUpdatedAt: "2026-11-14T04:00:00.000Z",
    usageRows: [
      {
        label: "Current usage",
        sourcePath: "getUsageInfo.3[0]",
        providerPercent: currentPct,
        percentMeaning: "used",
        timestampMeaning: "window_refresh",
        providerTimestamp: "2026-11-14T09:00:00.000Z",
      },
      {
        label: "Weekly limit",
        providerPercent: weeklyPct,
        percentMeaning: "used",
        timestampMeaning: "window_refresh",
        providerTimestamp: "2026-11-20T09:00:00.000Z",
      },
    ],
  };
}

/**
 * Creates a synchronized gate/seen promise pair for deterministic async route timing.
 */
export function createGate() {
  let release, markSeen;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = new Promise((resolve) => { markSeen = resolve; });
  return { gate, seen, release, markSeen };
}
