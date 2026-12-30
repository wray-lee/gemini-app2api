import { test, expect } from "@playwright/test";
import {
  installAdminFixtures,
  login,
  route,
  syntheticOAuth,
  oneClickOAuth,
  createGate,
} from "./admin-spec-helpers.mjs";

const state = installAdminFixtures(test);

test("one-click Google sign-in requests a new tab, cancels cleanly and shows verified email only after completion", async ({ page }) => {
  const f = state.f;
  const oauth = syntheticOAuth(f);
  await login(page, f);
  await route(page, "accounts");
  await expect(page.locator("#add-account")).toHaveText("Google sign-in");
  let statusReads = 0;
  page.on("request", (r) => {
    if (/\/admin\/api\/accounts\/login\//.test(r.url()) && r.method() === "GET") statusReads++;
  });
  const cancelledPopup = await oneClickOAuth(page, f);
  expect(f.store.data.accounts).toHaveLength(2);
  await expect(page.locator("main")).not.toContainText("synthetic@example.invalid");
  await page.locator("#dialog-cancel").click();
  await expect.poll(() => [...f.app.accounts.flows.values()][0]?.status).toBe("cancelled");
  await expect.poll(() => cancelledPopup.isClosed()).toBe(true);
  const cancelledReads = statusReads;
  await page.waitForTimeout(1200);
  expect(statusReads).toBe(cancelledReads);
  const completedPopup = await oneClickOAuth(page, f);
  expect(f.store.data.accounts).toHaveLength(2);
  oauth.complete();
  await expect.poll(() => f.store.data.accounts.length).toBe(3);
  await expect(page.locator("#action-dialog")).not.toBeVisible();
  await expect.poll(() => completedPopup.isClosed()).toBe(true);
  await expect(page.locator("#accounts-results")).toContainText("synthetic@example.invalid");
  expect(f.store.data.accounts.at(-1).label).toBe("synthetic@example.invalid");
  // Manual rename remains available after automatic identity labelling.
  const createdId = f.store.data.accounts.at(-1).id;
  await page.locator(`[data-account-card="${createdId}"] [data-action="open-drawer"]`).click();
  await expect(page.locator("#account-drawer")).toBeVisible();
  await page.locator(`#account-drawer [data-action="rename-account"][data-id="${createdId}"]`).click();
  await expect(page.locator("#dialog-label")).toHaveValue("synthetic@example.invalid");
  await page.locator("#dialog-cancel").click();
  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();
  expect(f.seen.length).toBe(0);
});

test("blocked OAuth popup exposes fallback only and still completes automatically", async ({ page }) => {
  const f = state.f;
  const oauth = syntheticOAuth(f);
  await login(page, f);
  await route(page, "accounts");
  await page.evaluate(() => { window.open = () => null; });
  await page.locator("#add-account").click();
  await expect(page.locator("#oauth-open")).toBeVisible();
  await expect(page.locator("#oauth-open")).toHaveAttribute("href", /^https:\/\/accounts\.google\.com\//);
  await expect(page.locator("#action-dialog")).toContainText("could not open");
  await expect(page.locator("#dialog-label")).toHaveCount(0);
  const fallbackPopup = page.waitForEvent("popup");
  await page.locator("#oauth-open").click();
  const fallback = await fallbackPopup;
  await expect(fallback).toHaveURL(/^https:\/\/accounts\.google\.com\//);
  oauth.complete();
  await expect(page.locator("#action-dialog")).not.toBeVisible();
  await expect(page.locator("#accounts-results")).toContainText("synthetic@example.invalid");
  expect(f.seen.length).toBe(0);
});

test("OAuth failure and expiry are recoverable and do not invent account success", async ({ page }) => {
  const f = state.f;
  const oauth = syntheticOAuth(f);
  await login(page, f);
  await route(page, "accounts");
  const failedPopup = await oneClickOAuth(page, f);
  oauth.fail();
  await expect(page.locator("#oauth-error")).toBeVisible();
  await expect(page.locator("#dialog-description")).toContainText("did not complete");
  await expect.poll(() => failedPopup.isClosed()).toBe(true);
  expect(f.store.data.accounts).toHaveLength(2);
  await expect(page.locator("#oauth-retry")).toBeEnabled();
  await page.locator("#dialog-cancel").click();
  const expiredPopup = await oneClickOAuth(page, f);
  [...f.app.accounts.flows.values()].at(-1).expiresAt = Date.now() - 1;
  await expect(page.locator("#dialog-description")).toContainText("expired");
  await expect.poll(() => expiredPopup.isClosed()).toBe(true);
  await expect(page.locator("#oauth-retry")).toBeEnabled();
  expect(f.store.data.accounts).toHaveLength(2);
  expect(f.seen.length).toBe(0);
});

test("cancelling while OAuth POST is pending retires the eventual flow without navigating Google", async ({ page }) => {
  const f = state.f;
  syntheticOAuth(f);
  await login(page, f);
  await route(page, "accounts");
  let release;
  const ready = new Promise((resolve) => { release = resolve; });
  await page.route("**/admin/api/accounts/login", async (r) => { await ready; await r.continue(); });
  const popupPromise = page.waitForEvent("popup");
  await page.locator("#add-account").click();
  const popup = await popupPromise;
  await page.locator("#dialog-cancel").click();
  await expect.poll(() => popup.isClosed()).toBe(true);
  release();
  await expect.poll(() => [...f.app.accounts.flows.values()][0]?.status).toBe("cancelled");
  expect(f.store.data.accounts).toHaveLength(2);
  await expect(page.locator("#action-dialog")).not.toBeVisible();
  expect(f.seen.length).toBe(0);
});

test("remote manual OAuth callback paste recovers from bad state and completes sign-in", async ({ page }) => {
  const f = state.f;
  let resolveDone, rejectDone;
  let used = false;
  f.app.accounts.identify = async () => ({ email: "remote-manual@example.invalid", subject: "remote-manual-subject" });
  f.app.accounts.login = async () => ({
    authorizationUrl: "https://accounts.google.com/o/oauth2/auth?synthetic=manual&state=valid-state",
    done: new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; }),
    close() { used = true; rejectDone(Error("synthetic cancellation")); },
    async completeCallbackUrl(rawInput) {
      if (used) throw Object.assign(Error("already used"), { code: "LOGIN_ALREADY_USED" });
      const trimmed = String(rawInput).trim();
      const parsed = trimmed.startsWith("http://") || trimmed.startsWith("https://")
        ? new URL(trimmed)
        : new URL(trimmed.startsWith("?") ? trimmed : `?${trimmed}`, "http://127.0.0.1");
      if (parsed.searchParams.get("state") !== "valid-state") {
        throw Object.assign(Error("bad state"), { code: "INVALID_LOGIN_STATE" });
      }
      if (!parsed.searchParams.get("code")) {
        throw Object.assign(Error("missing code"), { code: "INVALID_CALLBACK_URL" });
      }
      used = true;
      const tokens = { accessToken: "synthetic-manual-access", refreshToken: "synthetic-manual-refresh", expiresInSeconds: 3600 };
      resolveDone(tokens);
      return tokens;
    },
  });
  await login(page, f);
  await route(page, "accounts");
  const popup = await oneClickOAuth(page, f);
  await expect(page.locator("#oauth-manual-callback")).toBeVisible();
  await expect(page.locator("#oauth-manual-callback")).not.toHaveAttribute("open", "");
  await page.locator("#oauth-manual-callback > summary").click();
  await expect(page.locator("#oauth-callback-url")).toBeVisible();
  await expect(page.locator("#oauth-callback-url")).toBeEnabled();
  await expect(page.locator("#oauth-callback-submit")).toBeEnabled();

  // Bad state submitted with Enter keeps dialog open and shows inline error.
  await page.locator("#oauth-callback-url").fill("http://localhost:54321/?state=wrong&code=abc");
  await page.locator("#oauth-callback-url").press("Enter");
  await expect(page.locator("#oauth-callback-feedback")).toContainText("INVALID_LOGIN_STATE");
  await expect(page.locator("#oauth-waiting")).toBeVisible();
  await expect(page.locator("#oauth-callback-url")).toBeEnabled();

  // Valid query-only paste completes the flow and adds the account.
  await page.locator("#oauth-callback-url").fill("?state=valid-state&code=valid-code");
  await page.locator("#oauth-callback-submit").click();
  await expect.poll(() => f.store.data.accounts.length).toBe(3);
  await expect(page.locator("#action-dialog")).not.toBeVisible();
  await expect.poll(() => popup.isClosed()).toBe(true);
  await expect(page.locator("#accounts-results")).toContainText("remote-manual@example.invalid");
  expect(f.seen.length).toBe(0);
});

test("OAuth rejects non-Google authorization URLs and permits an explicit retry", async ({ page }) => {
  const f = state.f;
  syntheticOAuth(f);
  f.app.accounts.login = async () => ({
    authorizationUrl: "https://accounts.google.com.attacker.invalid/authorize",
    done: new Promise(() => {}),
    close() {},
  });
  await login(page, f);
  await route(page, "accounts");
  const popupPromise = page.waitForEvent("popup");
  await page.locator("#add-account").click();
  const popup = await popupPromise;
  await expect(page.locator("#oauth-error")).toContainText("INVALID_RESPONSE");
  await expect.poll(() => popup.isClosed()).toBe(true);
  await expect(page.locator("#oauth-open")).toHaveCount(0);
  await expect.poll(() => [...f.app.accounts.flows.values()][0]?.status).toBe("cancelled");
  const oauth = syntheticOAuth(f);
  const retryPopup = page.waitForEvent("popup");
  await page.locator("#oauth-retry").click();
  const retry = await retryPopup;
  await expect(retry).toHaveURL(/^https:\/\/accounts\.google\.com\//);
  oauth.complete();
  await expect(page.locator("#action-dialog")).not.toBeVisible();
  await expect(page.locator("#accounts-results")).toContainText("synthetic@example.invalid");
  expect(f.seen.length).toBe(0);
});

test("OAuth status authentication expiry closes only the owned popup and returns to admin login", async ({ page }) => {
  const f = state.f;
  syntheticOAuth(f);
  await login(page, f);
  await route(page, "accounts");
  const popup = await oneClickOAuth(page, f);
  await page.route("**/admin/api/accounts/login/*", (r) => r.request().method() === "GET"
    ? r.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: { code: "ADMIN_LOGIN_REQUIRED", message: "Synthetic expiry" } }) })
    : r.continue());
  await expect(page.locator("#login-form")).toBeVisible();
  await expect(page.locator("#login-error")).toContainText("expired");
  await expect.poll(() => popup.isClosed()).toBe(true);
  await expect(page.locator("#oauth-waiting")).toHaveCount(0);
  expect(f.store.data.accounts).toHaveLength(2);
  expect(f.seen.length).toBe(0);
});

test("per-account quota display and explicit refresh do not query other accounts", async ({ page }) => {
  const f = state.f;
  const old = new Date(Date.now() - 3600000).toISOString();
  const next = new Date(Date.now() + 3600000).toISOString();
  f.store.data.accounts[0].quota = {
    source: "official",
    provider: "google-robin",
    status: "ok",
    updatedAt: old,
    lastAttemptAt: old,
    budgets: [{ sourcePath: "clientGenerateResponse.20.1[0]", available: 12, max: 20, remainingPercent: 60, unit: 1, refillAt: next, scope: "unknown" }],
    refills: [],
    usageRows: [
      { label: "Weekly limit", providerPercent: 25, providerTimestamp: next },
      { label: "Current usage", providerPercent: 0, providerTimestamp: next, helpTitle: "How limits work", helpItems: [{ label: "Current usage", description: "Your usage over a 5-hour window." }] },
    ],
  };
  f.store.save();
  const queried = [];
  await page.route("**/admin/api/accounts/*/quota", async (request) => {
    queried.push(request.request().url().split("/").at(-2));
    expect(request.request().method()).toBe("POST");
    expect(request.request().postDataJSON()).toEqual({});
    await request.fulfill({ json: { quota: f.store.data.accounts[0].quota } });
  });
  await login(page, f);
  await route(page, "accounts");
  const drawer = page.locator("#account-drawer");
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(drawer).toBeVisible();
  const a = drawer.locator('[data-quota="acc-0"]');
  const b = drawer.locator('[data-quota="acc-1"]');
  await expect(a).toContainText("12 / 20");
  await expect(a).toContainText("Remaining: 60%");
  await expect(a).toContainText("Next refill:");
  await expect(a).not.toContainText(/Google reported|Stale|Cached/);
  await expect(a).toContainText("Weekly limit");
  await expect(a).toContainText("Current usage");
  await expect(a.locator("[data-quota-percent]").nth(0)).toHaveText("0%");
  await expect(a.locator("[data-quota-percent]").nth(1)).toHaveText("25%");
  await expect(a.locator("[data-quota-provider-time] time").first()).toHaveAttribute("datetime", next);
  await a.locator("[data-quota-details] > summary").click();
  await expect(a).toContainText("Your usage over a 5-hour window.");
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]').click();
  await expect(b).toContainText("No usage data yet");
  await expect(b).toContainText("Refill / reset time not supplied");
  expect(queried).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await a.locator('[data-action="refresh-quota"]').click();
  await expect.poll(() => queried).toEqual(["acc-0"]);
  await expect(a.locator('[data-action="refresh-quota"]')).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]').click();
  await expect(b).not.toContainText("12 / 20");
  await page.keyboard.press("Escape");
  expect(f.seen).toHaveLength(0);
});

test("account quota pending, failed and successful refresh retain cached values and disclosure state", async ({ page }) => {
  const f = state.f;
  const observed = new Date().toISOString();
  f.store.data.accounts[0].quota = {
    source: "official",
    status: "ok",
    updatedAt: observed,
    usageUpdatedAt: observed,
    usageRows: [{ label: "Provider supplied label", providerPercent: 17 }],
    budgets: [],
    refills: [],
  };
  f.store.save();
  const pending = createGate();
  const calls = [];
  await page.route("**/admin/api/accounts/*/quota", async (r) => {
    calls.push(r.request().url().split("/").at(-2));
    await pending.gate;
    await r.fulfill({ status: 503, json: { error: { code: "QUOTA_FIXTURE_FAILED", message: "PRIVATE_FIXTURE_MESSAGE" } } });
  });
  await login(page, f);
  await route(page, "accounts");
  const drawer = page.locator("#account-drawer");
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(drawer).toBeVisible();
  const quota = drawer.locator('[data-quota="acc-0"]');
  const refresh = quota.locator('[data-action="refresh-quota"]');
  await expect(quota.locator("[data-quota-provider-time]")).toHaveText("Google quota time: —");
  await quota.locator("summary").click();
  await refresh.focus();
  await page.keyboard.press("Enter");
  await expect(refresh).toBeDisabled();
  await expect(refresh).toContainText("Refreshing");
  expect(await page.evaluate(() => document.activeElement?.id)).toBe("account-drawer");
  await expect(quota.locator(".quota-tiles")).toHaveAttribute("aria-busy", "true");
  await expect(quota.locator("[data-quota-feedback]")).toContainText("Updating usage");
  await expect(quota.locator("[data-quota-percent]")).toHaveText("17%");
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]').click();
  await expect(drawer.locator('[data-quota="acc-1"] [data-action="refresh-quota"]')).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  pending.release();
  await expect(refresh).toBeEnabled();
  await expect(refresh).toBeFocused();
  await expect(quota).toContainText("Update failed. Showing previous values.");
  await expect(quota.locator("[data-quota-details]")).toHaveAttribute("open", "");
  await expect(quota.locator("[data-quota-feedback]")).toContainText("QUOTA_FIXTURE_FAILED");
  await expect(page.locator("body")).not.toContainText("PRIVATE_FIXTURE_MESSAGE");
  await page.unroute("**/admin/api/accounts/*/quota");
  await page.route("**/admin/api/accounts/*/quota", (r) => {
    calls.push(r.request().url().split("/").at(-2));
    return r.fulfill({ json: { quota: f.store.data.accounts[0].quota } });
  });
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await expect(quota).not.toContainText("Update failed");
  await expect(quota.locator("[data-quota-percent]")).toHaveText("17%");
  await page.keyboard.press("Escape");
  expect(calls).toEqual(["acc-0", "acc-0"]);
  expect(f.seen).toHaveLength(0);
});

for (const width of [390, 1440]) {
  test(`technical quota and model evidence stay accessible in details at ${width}px`, async ({ page }) => {
    const f = state.f;
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 3600000).toISOString();
    const base = { enabled: true, authenticationStatus: "signed_in", status: "ready", requests: 12, failures: 1, inFlight: 0, modelStates: {} };
    const accounts = [
      { ...base, id: "acc-0", quota: { source: "official", status: "ok", updatedAt: now, usageRows: [{ label: "Provider alpha", providerPercent: 0 }, { label: "Provider beta", providerPercent: 37 }] }, modelStates: { "gemini-neon": { state: "verified", checkedAt: now } } },
      { ...base, id: "acc-1", label: "Synthetic attention", status: "cooldown", quota: { source: "official", status: "error", errorCode: "QUOTA_FIXTURE_FAILED", updatedAt: old, usageRows: [{ label: "Different observation A", providerPercent: 10, observedAt: old }, { label: "Different observation B", providerPercent: 20, observedAt: now }] }, modelStates: { "gemini-neon": { state: "rejected", checkedAt: now } } },
      { ...base, id: "acc-2", label: "Synthetic sign-in", status: "login_required", authenticationStatus: "login_required" },
      { ...base, id: "acc-3", label: "Synthetic disabled", enabled: false, status: "disabled" },
    ];
    let quotaRequests = 0;
    await page.route("**/admin/api/accounts", (r) => r.fulfill({ json: { accounts } }));
    await page.route("**/admin/api/accounts/*/quota", (r) => { quotaRequests++; return r.abort(); });
    await page.setViewportSize({ width, height: 1000 });
    await login(page, f);
    const card = page.locator('[data-account-card="acc-0"]');
    const drawer = page.locator("#account-drawer");
    await expect(card.locator('[data-slot="current"] .daily-value')).toHaveText("—");

    await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
    await expect(drawer).toBeVisible();
    await expect(drawer.locator("[data-quota-value-note]")).toContainText("not a remaining balance");
    await expect(drawer.locator("[data-quota-percent]")).toHaveText(["0%", "37%"]);
    await expect(drawer.locator("[data-model-checked-at]")).toContainText("Last verified:");
    await drawer.locator('[data-action="remove-account"]').click();
    await expect(page.locator("#action-dialog")).toContainText("does NOT revoke");
    await page.locator("#dialog-cancel").click();
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();

    await page.locator('[data-account-card="acc-1"] [data-action="open-drawer"]').click();
    await expect(drawer.locator("[data-quota-observed]")).toHaveCount(2);
    await expect(drawer.locator("[data-quota-feedback]")).toContainText("QUOTA_FIXTURE_FAILED");
    await expect(drawer.locator("[data-model-checked-at]")).toContainText("Last rejected:");
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();

    await page.locator('[data-account-card="acc-2"] [data-action="open-drawer"]').click();
    await expect(drawer.locator("[data-quota-block-reason]")).toHaveText("Sign in again to refresh.");
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();

    await page.locator('[data-account-card="acc-3"] [data-action="open-drawer"]').click();
    await expect(drawer.locator("[data-quota-block-reason]")).toHaveText("Enable this account to refresh.");
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();

    await page.locator("#lang-zh-HK").click();
    await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
    await expect(drawer.locator("[data-quota-value-note]")).toContainText("不等於剩餘額度");
    await expect(drawer.locator("[data-model-checked-at]")).toContainText("上次成功驗證");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(quotaRequests).toBe(0);
    expect(f.seen).toHaveLength(0);
  });
}

test("drawer distinguishes capacity-saturated signed-in accounts from sign-in errors in en and zh-HK", async ({ page }) => {
  const f = state.f;
  const busyAccount = {
    id: "acc-busy",
    label: "Busy workspace",
    enabled: true,
    authenticationStatus: "signed_in",
    status: "ready",
    routingAllowed: true,
    routingEligible: false,
    requests: 12,
    failures: 0,
    inFlight: 2,
    modelStates: { "gemini-neon": { state: "unverified" } },
  };
  const unexplainedAccount = {
    id: "acc-unexplained",
    label: "Unexplained workspace",
    enabled: true,
    authenticationStatus: "signed_in",
    status: "unknown",
    routingAllowed: true,
    routingEligible: false,
    requests: 1,
    failures: 0,
    inFlight: 0,
    modelStates: { "gemini-neon": { state: "unverified" } },
  };
  const mockedAccounts = [busyAccount, unexplainedAccount];

  await page.route("**/admin/api/overview", async (r) => {
    const response = await r.fetch();
    const data = await response.json();
    await r.fulfill({ json: { ...data, accounts: mockedAccounts } });
  });
  await page.route("**/admin/api/accounts", async (r) => {
    if (r.request().method() !== "GET") return r.continue();
    return r.fulfill({ json: { accounts: mockedAccounts } });
  });

  await login(page, f);

  await page.locator('[data-account-card="acc-busy"] [data-action="open-drawer"]').click();
  const drawer = page.locator("#account-drawer");
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText("Busy (at per-account in-flight limit)");
  await expect(drawer).not.toContainText("Unavailable until signed in");
  await page.locator("#drawer-close").click();
  await expect(drawer).toBeHidden();

  await page.locator('[data-account-card="acc-unexplained"] [data-action="open-drawer"]').click();
  await expect(drawer).toContainText("Not currently eligible for new requests");
  await expect(drawer).not.toContainText("Unavailable until signed in");
  await page.locator("#drawer-close").click();

  await page.locator("#lang-zh-HK").click();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-HK");

  await page.locator('[data-account-card="acc-busy"] [data-action="open-drawer"]').click();
  await expect(drawer).toContainText("忙碌中（已達單一帳戶並行上限）");
  await expect(drawer).not.toContainText("需登入後方可使用");
  await page.locator("#drawer-close").click();

  await page.locator('[data-account-card="acc-unexplained"] [data-action="open-drawer"]').click();
  await expect(drawer).toContainText("目前未能接收新請求");
  await expect(drawer).not.toContainText("需登入後方可使用");

  expect(f.seen).toHaveLength(0);
});

test("account reconnect sends target accountId with acceptTerms=false, preserves retry target, and restores focus on drawer cancel and card completion", async ({ page }) => {
  const f = state.f;
  await page.setViewportSize({ width: 390, height: 800 });
  const reconnectState = { broken: true, loginPosts: [], pollMode: "pending" };
  const makeAccounts = () => [
    {
      id: "acc-broken",
      label: "Custom Broken Account",
      enabled: true,
      authenticationStatus: reconnectState.broken ? "auth_error" : "signed_in",
      status: reconnectState.broken ? "auth_error" : "ready",
      routingAllowed: true,
      requests: 5,
      failures: 1,
      inFlight: 0,
      modelStates: { "gemini-neon": { state: "unverified" } },
    },
  ];
  await page.route("**/admin/api/overview", async (r) => {
    const res = await r.fetch();
    const data = await res.json();
    await r.fulfill({ json: { ...data, accounts: makeAccounts() } });
  });
  await page.route("**/admin/api/accounts", async (r) => {
    if (r.request().method() !== "GET") return r.continue();
    await r.fulfill({ json: { accounts: makeAccounts() } });
  });
  await page.route("**/admin/api/accounts/login", async (r) => {
    if (r.request().method() !== "POST") return r.continue();
    reconnectState.loginPosts.push(r.request().postDataJSON());
    await r.fulfill({
      status: 201,
      json: {
        flowId: `flow-${reconnectState.loginPosts.length}`,
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?synthetic=1",
        expiresAt: new Date(Date.now() + 600000).toISOString(),
        acceptTerms: false,
      },
    });
  });
  await page.route("**/admin/api/accounts/login/*", async (r) => {
    if (r.request().method() === "DELETE") return r.fulfill({ status: 200, json: { cancelled: true } });
    if (reconnectState.pollMode === "mismatch") {
      return r.fulfill({ status: 200, json: { status: "failed", errorCode: "OAUTH_ACCOUNT_MISMATCH" } });
    }
    if (reconnectState.pollMode === "completed") {
      reconnectState.broken = false;
      return r.fulfill({ status: 200, json: { status: "completed", termsStatus: "unknown" } });
    }
    return r.fulfill({ status: 200, json: { status: "pending", phase: "oauth" } });
  });
  await page.addInitScript(() => {
    window.open = () => ({ closed: false, close() {}, location: { replace() {} } });
  });

  await login(page, f);
  // Check topbar Accept Gemini ToS — reconnect must NOT inherit it.
  await page.locator("#login-accept-terms").check();

  // 1. Drawer reconnect -> Escape cancel returns focus to #drawer-reconnect (NOT document.body)
  await page.locator('[data-account-card="acc-broken"] [data-action="open-drawer"]').click();
  const drawerReconnect = page.locator("#drawer-reconnect");
  await expect(drawerReconnect).toBeVisible();
  await expect(drawerReconnect).toHaveClass(/reconnect-btn/);
  await drawerReconnect.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#action-dialog")).toContainText("Custom Broken Account");
  expect(reconnectState.loginPosts[0]).toEqual({ acceptTerms: false, accountId: "acc-broken" });
  await page.keyboard.press("Escape");
  await expect(page.locator("#action-dialog")).toBeHidden();
  await expect(drawerReconnect).toBeFocused();
  await page.locator("#drawer-close").click();
  await expect(page.locator("#account-drawer")).toBeHidden();

  // 2. Card reconnect -> mismatch shows clear error & retry keeps target accountId -> completion moves focus to same card's open-drawer
  reconnectState.pollMode = "mismatch";
  const cardReconnect = page.locator('[data-account-card="acc-broken"] [data-action="reconnect-account"]');
  await expect(cardReconnect).toBeVisible();
  await cardReconnect.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#oauth-error")).toContainText("OAUTH_ACCOUNT_MISMATCH");
  await expect(page.locator("#oauth-retry")).toHaveAttribute("data-target-account-id", "acc-broken");

  reconnectState.pollMode = "completed";
  await page.locator("#oauth-retry").click();
  await expect(page.locator("#action-dialog")).toBeHidden();
  expect(reconnectState.loginPosts[2]).toEqual({ acceptTerms: false, accountId: "acc-broken" });
  await expect(cardReconnect).toHaveCount(0);
  await expect(page.locator('[data-account-card="acc-broken"] [data-action="open-drawer"]')).toBeFocused();
});
