import { test, expect } from "@playwright/test";
import { fixture } from "../gateway-fixture.mjs";
import {
  installAdminFixtures,
  login,
  route,
  createGate,
} from "./admin-spec-helpers.mjs";

const state = installAdminFixtures(test);

test("demo is network-free, responsive, bilingual, themed and keyboard reachable", async ({
  page,
  context,
}) => {
  const f = state.f;
  const network = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/") || !r.url().startsWith(f.base)) network.push(r.url());
  });
  await page.goto(f.base + "/admin/?demo=1");
  await expect(page.locator("#demo-banner")).toBeVisible();
  await page.locator("#theme-toggle").click();
  await page.locator("#lang-zh-HK").click();
  await route(page, "accounts");
  const demoPopups = [];
  context.pages().forEach((p) => { if (p !== page) demoPopups.push(p); });
  page.on("popup", (popup) => demoPopups.push(popup));
  await expect(page.locator("#add-account")).toHaveText("Google 登入");
  await page.locator("#add-account").click();
  await expect(page.locator("#action-dialog")).toContainText("不會開啟視窗");
  await expect(page.locator("#dialog-label")).toHaveCount(0);
  await page.locator("#dialog-cancel").click();
  expect(demoPopups).toEqual([]);
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-HK");
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const name of [
      "overview",
      "accounts",
      "sessions",
      "requests",
      "models",
      "keys",
      "settings",
    ]) {
      await page.goto(f.base + "/admin/?demo=1#" + name);
      await expect(page.locator(`[data-page="${name}"]`)).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      ).toBe(true);
    }
  }
  await page.keyboard.press("Tab");
  expect(
    await page.evaluate(() => document.activeElement !== document.body),
  ).toBe(true);
  expect(network).toEqual([]);
  expect(f.seen.length).toBe(0);
});

test("demo mode computes ready dynamically across mutations and scenarios while displaying helium telemetry", async ({ page }) => {
  const f = state.f;
  await page.goto(f.base + "/admin/?demo=1");
  await expect(page.locator('[data-page="accounts"]')).toBeVisible();

  await page.locator('[data-account-card="acct_primary"] [data-action="open-drawer"]').click();
  const drawerTelemetry = page.locator('#account-drawer [data-account-model-telemetry="acct_primary"]');
  await expect(drawerTelemetry).toBeVisible();
  await expect(drawerTelemetry).toContainText("gemini-helium");
  await page.locator("#drawer-close").click();

  await route(page, "overview");
  await expect(page.locator("#overview-status")).toContainText("Local routing available");
  await expect(page.locator("#overview-status")).toContainText("2 routable accounts");
  await expect(page.locator('#overview-model-telemetry [data-telemetry-model="gemini-helium"]')).toContainText("1,891/1,904 ok");

  // Disabling remaining eligible accounts updates demo.ready dynamically to false.
  await route(page, "accounts");
  await page.locator('[data-action="toggle-account"][data-id="acct_secondary"]').click();
  await expect(page.locator('[data-action="toggle-account"][data-id="acct_secondary"]')).toHaveAttribute("aria-checked", "false");
  await page.locator('[data-action="toggle-account"][data-id="acct_reserve"]').click();
  await expect(page.locator('[data-action="toggle-account"][data-id="acct_reserve"]')).toHaveAttribute("aria-checked", "false");

  await route(page, "overview");
  await expect(page.locator("#overview-status")).toContainText("Local routing unavailable");
  await expect(page.locator("#overview-status")).toContainText("0 routable accounts");

  // Scenario switching derives ready truthfully for both empty and auth fixtures.
  await page.locator("#demo-scenario").selectOption("empty");
  await expect(page.locator("#overview-status")).toContainText("Local routing unavailable");
  await expect(page.locator('#overview-model-telemetry [data-telemetry-model="gemini-helium"]')).toContainText("Idle");

  await page.locator("#demo-scenario").selectOption("auth");
  await expect(page.locator("#overview-status")).toContainText("Local routing available");
  await expect(page.locator("#overview-status")).toContainText("1 routable accounts");

  // Demo mode keeps the topbar star link but never shows the dismissible star prompt banner.
  await expect(page.locator("#topbar-github-star")).toHaveAttribute("href", "https://github.com/ShawTim/gemini-app2api");
  await expect(page.locator("#star-prompt-banner")).toHaveCount(0);

  expect(f.seen).toHaveLength(0);
});

test("local passwordless admin skips login but keeps session, CSRF and API-key boundaries", async ({ page, context }) => {
  await state.f.close();
  state.f = await fixture({ adminPassword: "" });
  const f = state.f;
  let loginPosts = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/admin/api/login")) loginPosts++;
  });
  await page.goto(f.base + "/admin/");
  await expect(page.locator('[data-page="accounts"]')).toBeVisible();
  await expect(page.locator("#admin-password")).toHaveCount(0);
  await expect(page.locator("#logout")).toHaveCount(0);
  await expect(page.locator("#sidebar-logout")).toHaveCount(0);
  expect(loginPosts).toBe(0);
  const cookie = (await context.cookies()).find((item) => item.name === "gateway_admin");
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Strict" });
  const rejected = await page.evaluate(async () => {
    const response = await fetch("/admin/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ timeoutMs: 123000 }),
    });
    return { status: response.status, code: (await response.json()).error.code };
  });
  expect(rejected).toEqual({ status: 403, code: "CSRF_REJECTED" });
  expect((await page.request.get(f.base + "/v1/models")).status()).toBe(401);
  await route(page, "keys");
  await page.locator("#create-key").click();
  await page.locator("#dialog-label").fill("Passwordless browser fixture");
  await page.locator("#dialog-confirm").click();
  await expect(page.locator("#created-key-secret")).toBeVisible();
  await page.locator("#dialog-cancel").click();
  await context.clearCookies();
  await page.reload();
  await expect(page.locator('[data-page="keys"]')).toBeVisible();
  await expect(page.locator("#admin-password")).toHaveCount(0);
  expect(loginPosts).toBe(0);
  expect(f.seen.length).toBe(0);
});

test("upstream Google 401 errors on account actions never expire admin session or wipe drafts", async ({ page }) => {
  const f = state.f;
  await login(page, f);
  await route(page, "settings");
  await page.locator("#setting-timeoutMs").fill("91000");
  await route(page, "playground");
  await page.locator("#playground-prompt").fill("Retained synthetic operator prompt");
  await route(page, "accounts");
  await expect(page.locator("#settings-draft-indicator")).toBeVisible();

  await page.route("**/admin/api/accounts/acc-0/subscription", (r) => r.fulfill({
    status: 401,
    contentType: "application/json",
    body: JSON.stringify({ error: { code: "SUBSCRIPTION_AUTH_REJECTED", message: "Upstream Google 401" } }),
  }));
  await page.route("**/admin/api/accounts/acc-0/test", (r) => r.fulfill({
    status: 401,
    contentType: "application/json",
    body: JSON.stringify({ error: { code: "NATIVE_PERMISSION_OR_AUTH", message: "Upstream Google 401" } }),
  }));

  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(page.locator("#account-drawer")).toBeVisible();
  await page.locator('#account-drawer [data-subscription="acc-0"] [data-action="refresh-subscription"]').click();
  await expect(page.locator('#account-drawer [data-subscription="acc-0"] [data-subscription-feedback]')).toContainText("SUBSCRIPTION_AUTH_REJECTED");
  await expect(page.locator("#login-form")).toHaveCount(0);
  await page.locator('#account-drawer [data-provider-model="gemini-helium"] [data-action="test-model"]').click();
  await expect(page.locator('#account-drawer [data-provider-model="gemini-helium"] [data-model-test-result]')).toHaveText("Fail");
  await expect(page.locator("#login-form")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();
  await expect(page.locator("#settings-draft-indicator")).toBeVisible();

  await route(page, "playground");
  await expect(page.locator("#playground-prompt")).toHaveValue("Retained synthetic operator prompt");
  expect(f.seen).toHaveLength(0);
});

test("GitHub star topbar link and dismissible prompt banner render trilingually with zero overflow and persist dismissal", async ({ page, context }) => {
  const f = state.f;
  await context.route("https://**", (r) => r.abort());
  await login(page, f);
  const topbarStar = page.locator("#topbar-github-star");
  await expect(topbarStar).toBeVisible();
  await expect(topbarStar).toHaveAttribute("href", "https://github.com/ShawTim/gemini-app2api");
  await expect(topbarStar).toHaveAttribute("target", "_blank");
  await expect(topbarStar).toHaveAttribute("rel", "noopener noreferrer");

  const banner = page.locator("#star-prompt-banner");
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("GitHub star");
  await expect(page.locator("#star-prompt-cta")).toHaveAttribute("href", "https://github.com/ShawTim/gemini-app2api");

  // Check zh-HK, zh-CN, and mobile 390px zero overflow in dark and light themes.
  await page.locator("#lang-zh-HK").click();
  await expect(banner).toContainText("前往 GitHub 點 Star");
  await page.locator("#lang-zh-CN").click();
  await expect(banner).toContainText("去 GitHub 点个 Star");
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 860 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.locator("#theme-toggle").click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Dismissing hides banner permanently across reloads while topbar star link stays available.
  await page.locator("#star-prompt-dismiss").click();
  await expect(banner).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("gemini_star_prompt_dismissed"))).toBe("1");
  await page.reload();
  await expect(page.locator('[data-page="accounts"]')).toBeVisible();
  await expect(banner).toHaveCount(0);
  await expect(topbarStar).toBeVisible();
});

test("overview attention tiles, category chip, Sign-in needed filter, i18n and primary contrast", async ({ page }) => {
  const f = state.f;
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 300000).toISOString();
  const base = { enabled: true, authenticationStatus: "signed_in", status: "ready", requests: 4, failures: 0, inFlight: 0, modelStates: {} };
  const accounts = [
    { ...base, id: "acc-0", label: "Cooling account", status: "cooldown", cooldownUntil: future },
    { ...base, id: "acc-1", label: "Auth error account", status: "auth_error", authenticationStatus: "auth_error" },
    { ...base, id: "acc-2", label: "Login required account", status: "login_required", authenticationStatus: "login_required" },
    { ...base, id: "acc-3", label: "Disabled account", enabled: false, status: "disabled", authenticationStatus: "signed_in" },
  ];
  const failovers = [
    { at: now, sessionId: "sess-1", from: "acc-0", to: "acc-1", reason: "quota" },
    { at: now, sessionId: "sess-2", from: "acc-1", to: "acc-2", reason: "precondition" },
    { at: now, sessionId: "sess-3", from: "acc-2", to: "acc-0", reason: "tool_protocol" },
  ];
  await page.route("**/admin/api/overview", async (r) => {
    const response = await r.fetch();
    const data = await response.json();
    await r.fulfill({ json: { ...data, accounts, failovers } });
  });
  await page.route("**/admin/api/accounts", (r) => r.fulfill({ json: { accounts } }));

  await login(page, f);
  await route(page, "overview");
  await page.locator("#overview-details > summary").click();
  await expect(page.locator('[data-overview-category="pause"] strong')).toHaveText("1");
  await expect(page.locator('[data-overview-category="action"] strong')).toHaveText("2");

  await page.locator('[data-overview-category="pause"]').click();
  await expect(page.locator('[data-page="accounts"]')).toBeVisible();
  await expect(page.locator("#account-category-filter")).toBeVisible();
  await expect(page.locator("#account-category-filter")).toContainText("Routing paused");
  await expect(page.locator("[data-account-card]")).toHaveCount(1);
  await expect(page.locator('[data-account-card="acc-0"]')).toBeVisible();

  await page.locator("#clear-account-category").click();
  await expect(page.locator("#account-category-filter")).toHaveCount(0);
  await expect(page.locator("[data-account-card]")).toHaveCount(4);

  await page.locator("#account-status").selectOption("login_required");
  await expect(page.locator("[data-account-card]")).toHaveCount(2);
  await expect(page.locator('[data-account-card="acc-1"]')).toBeVisible();
  await expect(page.locator('[data-account-card="acc-2"]')).toBeVisible();
  await page.locator("#account-status").selectOption("");

  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(page.locator("#account-drawer")).toContainText("Cooldown");
  await expect(page.locator("#account-drawer")).toContainText("Signed in");
  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();

  const helpBtn = page.locator(".terms-help");
  await helpBtn.focus();
  await expect(page.locator("#login-terms-tooltip")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#login-terms-tooltip")).not.toBeVisible();

  for (const toggleTheme of [false, true]) {
    if (toggleTheme) await page.locator("#theme-toggle").click();
    const ratio = await page.locator("#refresh-all").evaluate((node) => {
      const style = getComputedStyle(node);
      const parse = (rgb) => rgb.match(/\d+/g).slice(0, 3).map((v) => {
        const s = Number(v) / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      const lum = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const fg = lum(parse(style.color));
      const bg = lum(parse(style.backgroundColor));
      return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    });
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  }

  await route(page, "sessions");
  await expect(page.locator("#session-results")).toContainText("Quota exhausted");
  await expect(page.locator("#session-results")).toContainText("Upstream precondition rejected");
  await expect(page.locator("#session-results")).toContainText("Tool format recovered");

  await page.locator("#lang-zh-HK").click();
  await expect(page.locator("#session-results")).toContainText("配額耗盡");
  await expect(page.locator("#session-results")).toContainText("上游前置條件被拒");
  await expect(page.locator("#session-results")).toContainText("工具格式錯誤後重試");

  await route(page, "accounts");
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(page.locator("#account-drawer")).toContainText("冷卻中");
  await expect(page.locator("#account-drawer")).toContainText("已登入");
  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(f.seen).toHaveLength(0);
});

test("drawer preserves deep links across delayed account list refresh, keeps scrolled controls in view on re-render, and wraps Tab focus", async ({ page }) => {
  const f = state.f;
  const acc0 = {
    id: "acc-0",
    label: "Primary account",
    enabled: true,
    authenticationStatus: "signed_in",
    status: "ready",
    routingAllowed: true,
    requests: 3,
    failures: 0,
    inFlight: 0,
    modelStates: {
      "gemini-helium": { state: "unverified" },
      "gemini-neon": { state: "unverified" },
      "gemini-auto": { state: "unverified" },
    },
  };
  const accDelayed = {
    id: "acc-delayed",
    label: "Delayed account",
    enabled: true,
    authenticationStatus: "signed_in",
    status: "ready",
    routingAllowed: true,
    requests: 2,
    failures: 0,
    inFlight: 0,
    modelStates: {
      "gemini-helium": { state: "unverified" },
      "gemini-neon": { state: "unverified" },
    },
  };
  const accRetry = {
    id: "acc-retry",
    label: "Retry account",
    enabled: true,
    authenticationStatus: "signed_in",
    status: "ready",
    routingAllowed: true,
    requests: 1,
    failures: 0,
    inFlight: 0,
    modelStates: {
      "gemini-helium": { state: "unverified" },
      "gemini-neon": { state: "unverified" },
    },
  };

  let currentAccounts = [acc0];
  let delayNextAccountsFetch = false;
  let failNextAccountsFetch = false;
  const accounts = createGate();

  await page.route("**/admin/api/overview", async (r) => {
    const response = await r.fetch();
    const data = await response.json();
    await r.fulfill({ json: { ...data, accounts: currentAccounts } });
  });
  await page.route("**/admin/api/accounts", async (r) => {
    if (r.request().method() !== "GET") return r.continue();
    if (delayNextAccountsFetch) {
      delayNextAccountsFetch = false;
      accounts.markSeen();
      await accounts.gate;
    }
    if (failNextAccountsFetch) {
      failNextAccountsFetch = false;
      return r.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "UPSTREAM_UNAVAILABLE" } }),
      });
    }
    return r.fulfill({ json: { accounts: currentAccounts } });
  });

  const quota = createGate();
  await page.route("**/admin/api/accounts/acc-0/quota", async (r) => {
    if (r.request().method() !== "POST") return r.continue();
    quota.markSeen();
    await quota.gate;
    acc0.quota = {
      source: "official",
      provider: "google-robin",
      status: "ok",
      updatedAt: new Date().toISOString(),
      usageRows: [
        { label: "Current usage", providerPercent: 18, percentMeaning: "used", timestampMeaning: "window_refresh", providerTimestamp: new Date(Date.now() + 3600000).toISOString() },
      ],
    };
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ quota: acc0.quota }) });
  });

  const subscription = createGate();
  await page.route("**/admin/api/accounts/acc-0/subscription", async (r) => {
    if (r.request().method() !== "POST") return r.continue();
    subscription.markSeen();
    await subscription.gate;
    acc0.subscription = {
      source: "official",
      status: "ok",
      tier: "pro",
      updatedAt: new Date().toISOString(),
    };
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ subscription: acc0.subscription }) });
  });

  const modelTest = createGate();
  await page.route("**/admin/api/accounts/acc-0/test", async (r) => {
    if (r.request().method() !== "POST") return r.continue();
    modelTest.markSeen();
    await modelTest.gate;
    return r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ model: "gemini-neon", choices: [{ message: { content: "Synthetic OK" } }] }),
    });
  });

  const isTargetInDrawerView = (selector) => page.evaluate((sel) => {
    const body = document.getElementById("drawer-body");
    const target = body?.querySelector(sel);
    if (!body || !target) return false;
    const br = body.getBoundingClientRect();
    const tr = target.getBoundingClientRect();
    return tr.top >= br.top && tr.bottom <= br.bottom;
  }, selector);

  await login(page, f);

  delayNextAccountsFetch = true;
  await page.evaluate(() => { location.hash = "accounts?account=acc-delayed&model=gemini-neon"; });
  await accounts.seen;
  await expect(page).toHaveURL(/#accounts\?account=acc-delayed&model=gemini-neon$/);
  await expect(page.locator("#account-drawer")).toBeHidden();

  currentAccounts = [acc0, accDelayed];
  accounts.release();

  await expect(page.locator("#account-drawer")).toBeVisible();
  await expect(page.locator("#account-drawer")).toContainText("Delayed account");
  await expect(page.locator("#account-models-acc-delayed")).toBeFocused();
  await expect(page).toHaveURL(/#accounts\?account=acc-delayed&model=gemini-neon$/);

  await page.reload();
  await expect(page.locator("#account-drawer")).toBeVisible();
  await expect(page.locator("#account-drawer")).toContainText("Delayed account");

  await page.evaluate(() => { location.hash = "accounts?account=acc-missing"; });
  await expect(page.locator("#account-drawer")).toBeHidden();
  expect(await page.evaluate(() => document.getElementById("app").inert)).toBe(false);
  await expect(page).toHaveURL(/#accounts$/);

  await page.setViewportSize({ width: 390, height: 520 });

  failNextAccountsFetch = true;
  await page.evaluate(() => { location.hash = "accounts?account=acc-retry&model=gemini-neon"; });
  await expect(page.locator("#page-error")).toBeVisible();
  await expect(page.locator("#account-drawer")).toBeHidden();
  expect(await page.evaluate(() => document.getElementById("app").inert)).toBe(false);
  await expect(page).toHaveURL(/#accounts\?account=acc-retry&model=gemini-neon$/);

  currentAccounts = [acc0, accDelayed, accRetry];
  await page.locator("#page-error button").click();
  await expect(page.locator("#account-drawer")).toBeVisible();
  await expect(page.locator("#account-drawer")).toContainText("Retry account");
  await expect(page.locator("#account-models-acc-retry")).toBeFocused();
  await expect(page).toHaveURL(/#accounts\?account=acc-retry&model=gemini-neon$/);
  expect(await isTargetInDrawerView("#account-models-acc-retry")).toBe(true);
  await page.locator("#drawer-close").click();
  await expect(page.locator("#account-drawer")).toBeHidden();

  const opener0 = page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]');
  await opener0.focus();
  await page.keyboard.press("Space");
  await expect(page.locator("#account-drawer")).toBeVisible();

  const refreshQuotaBtn = page.locator('#account-drawer [data-action="refresh-quota"][data-id="acc-0"]');
  await refreshQuotaBtn.scrollIntoViewIfNeeded();
  await refreshQuotaBtn.focus();
  await page.keyboard.press("Enter");
  await quota.seen;
  await page.evaluate(() => {
    const body = document.getElementById("drawer-body");
    body.scrollTop = body.scrollHeight;
  });
  quota.release();
  await expect(refreshQuotaBtn).toBeFocused();
  expect(await isTargetInDrawerView('[data-action="refresh-quota"][data-id="acc-0"]')).toBe(true);

  const refreshSubBtn = page.locator('#account-drawer [data-action="refresh-subscription"][data-id="acc-0"]');
  await refreshSubBtn.scrollIntoViewIfNeeded();
  await refreshSubBtn.focus();
  await page.keyboard.press("Enter");
  await subscription.seen;
  await page.evaluate(() => {
    const body = document.getElementById("drawer-body");
    body.scrollTop = body.scrollHeight;
  });
  subscription.release();
  await expect(refreshSubBtn).toBeFocused();
  expect(await isTargetInDrawerView('[data-action="refresh-subscription"][data-id="acc-0"]')).toBe(true);

  await page.evaluate(() => {
    const body = document.getElementById("drawer-body");
    body.scrollTop = body.scrollHeight;
  });
  const initialScrollTop = await page.evaluate(() => document.getElementById("drawer-body").scrollTop);
  expect(initialScrollTop).toBeGreaterThan(80);

  const drawerTestBtn = page.locator('#account-drawer [data-action="test-model"][data-id="acc-0"][data-model="gemini-neon"]');
  await drawerTestBtn.focus();
  await page.keyboard.press("Enter");
  await modelTest.seen;
  expect(await page.evaluate(() => document.getElementById("drawer-body").scrollTop)).toBeGreaterThan(80);
  modelTest.release();

  await expect(drawerTestBtn).toBeFocused();
  expect(await isTargetInDrawerView('[data-action="test-model"][data-id="acc-0"][data-model="gemini-neon"]')).toBe(true);

  await page.locator("#drawer-remove").focus();
  await page.keyboard.press("Tab");
  await expect(page.locator("#drawer-close")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.locator("#drawer-remove")).toBeFocused();

  await page.locator("#drawer-close").click();
  await expect(page.locator("#account-drawer")).toBeHidden();
  await expect(page).toHaveURL(/#accounts$/);
  await expect(opener0).toBeFocused();

  expect(f.seen).toHaveLength(0);
});
