import { test, expect } from "@playwright/test";
import fs from "node:fs/promises";
import {
  installAdminFixtures,
  login,
  route,
  makeQuota,
  createGate,
} from "./admin-spec-helpers.mjs";

const state = installAdminFixtures(test);

test("request filtering/pagination, safe export, sessions and audit are backend data", async ({
  page,
}) => {
  const f = state.f;
  for (let i = 0; i < 12; i++) {
    expect(
      (
        await f.api("/v1/chat/completions", {
          method: "POST",
          body: {
            model: "gemini-neon",
            messages: [{ role: "user", content: "private synthetic prompt" }],
          },
          headers: { "X-Session-ID": "browser-session" },
        })
      ).status,
    ).toBe(200);
  }
  await login(page, f);
  await route(page, "overview");
  await expect(page.locator("main")).toContainText("admin.login");
  await route(page, "sessions");
  await expect(page.locator("main")).toContainText("12");
  await page.locator("#session-search").fill("no-such-session-xyz");
  await expect(page.locator("#session-results")).toContainText("No matching records");
  await page.locator("[data-clear-session-search]").first().click();
  await expect(page.locator("#session-search")).toBeFocused();
  await expect(page.locator("#session-search")).toHaveValue("");
  await route(page, "requests");
  await page.locator("#request-page-size").selectOption("10");
  await expect(page.locator("#request-next")).toBeEnabled();
  await page.locator("#request-next").click();
  await expect(page.locator("#request-count")).toContainText("page 2");
  await expect(page.locator("#request-prev")).toBeFocused();
  await page.locator("#request-prev").click();
  await expect(page.locator("#request-count")).toContainText("page 1");
  await expect(page.locator("#request-next")).toBeFocused();
  await page.locator("#request-status").selectOption("errors");
  await expect(page.locator("#clear-request-status")).toContainText("Errors (4xx / 5xx)");
  await expect(page.locator("#request-count")).toContainText("0 matching");
  await page.locator("#request-status").selectOption("");
  await page.locator("#request-endpoint").selectOption("/v1/chat/completions");
  await expect(page.locator("#clear-request-endpoint")).toContainText("/v1/chat/completions");
  await page.locator("#request-sort").selectOption("slowest");
  await expect(page.locator("#clear-request-sort")).toContainText("Slowest first");
  await expect(page.locator("#request-summary")).toContainText("12 matched");
  await page.locator("#clear-request-filters").click();
  await page.locator("#request-model").selectOption("gemini-neon");
  const download = page.waitForEvent("download");
  await page.locator("#export-requests").click();
  const saved = await (await download).path();
  const exported = await fs.readFile(saved, "utf8");
  expect(JSON.parse(exported).requests).toHaveLength(12);
  expect(exported).not.toMatch(
    /private synthetic prompt|Synthetic answer|synthetic-refresh|Bearer/,
  );
  // Request inspector exposes one-click redacted bug report copy without account/request IDs
  await page.evaluate(() => {
    window.__copiedBugReport = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (v) => { window.__copiedBugReport = v; } },
    });
  });
  await page.locator("[data-request-id]").first().click();
  await page.locator("#copy-request-bug-report").click();
  const singleReport = await page.evaluate(() => window.__copiedBugReport);
  expect(singleReport).toContain("### Single Request Diagnostics (Redacted)");
  expect(singleReport).not.toMatch(/accountId|private synthetic prompt|Bearer/);
  await page.locator("#dialog-cancel").click();
});

test("playground requires explicit review and confirmation; navigation makes no inference", async ({
  page,
}) => {
  const f = state.f;
  await login(page, f);
  for (const name of [
    "accounts",
    "sessions",
    "requests",
    "models",
    "keys",
    "settings",
    "playground",
  ]) {
    await route(page, name);
  }
  expect(f.seen.length).toBe(0);
  await expect(page.locator("#playground-model")).toBeVisible();
  await page.locator("#playground-prompt").fill("Synthetic manual request");
  await page.locator("#playground-review").click();
  expect(f.seen.length).toBe(0);
  await page.locator("#dialog-cancel").click();
  expect(f.seen.length).toBe(0);
  await page.locator("#playground-review").click();
  await page.locator("#dialog-confirm").click();
  await expect(page.locator("#playground-output")).toHaveText("Synthetic answer");
  expect(f.seen.length).toBe(1);
});

test("Google error original and HTTP/gRPC statuses are shown as text in accounts and request inspection", async ({ page }) => {
  const f = state.f;
  const message = "com.google.assistant.boq.bard.application.utils.BardStatusException: Before proceeding, please accept our terms of service.";
  const markup = " <img src=x onerror=window.UPSTREAM_ERROR_EXECUTED=true>";
  let opened = 0;
  f.app.provider.openTurn = () => {
    opened++;
    return {
      events: { async *[Symbol.asyncIterator]() { yield { type: "end", httpStatus: 200, grpcStatus: 9 }; } },
      getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 9, grpcMessage: message + markup, ended: true, receivedBytes: 123 }),
      cancel() {},
    };
  };
  const r = await f.api("/v1/chat/completions", {
    method: "POST",
    body: { model: "gemini-neon", messages: [{ role: "user", content: "private synthetic prompt" }] },
  });
  expect(r.status).toBe(502);
  const requestId = r.headers.get("x-request-id");
  await r.text();
  await login(page, f);
  await route(page, "accounts");
  await expect(page.locator("[data-account-upstream-error] [data-upstream-message]")).toHaveCount(0);
  const erroredId = (await (await f.admin("accounts")).json()).accounts.find((a) => a.lastError).id;
  await page.locator(`[data-account-card="${erroredId}"] [data-action="open-drawer"]`).click();
  await expect(page.locator("#account-drawer")).toBeVisible();
  await expect(page.locator("#account-drawer [data-account-upstream-error] [data-upstream-message]")).toBeVisible();
  await expect(page.locator("#account-drawer [data-account-upstream-error] [data-upstream-message]")).toHaveText(message + markup);
  await expect(page.locator("#account-drawer [data-account-upstream-error]")).toContainText("Google HTTP 200 · gRPC 9");
  expect(await page.evaluate(() => Boolean(window.UPSTREAM_ERROR_EXECUTED))).toBe(false);
  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();
  await route(page, "requests");
  await page.locator(`[data-request-id="${requestId}"]`).click();
  await page.locator("#request-provider-details-toggle").click();
  await expect(page.locator("#action-dialog [data-upstream-message]")).toHaveText(message + markup);
  await expect(page.locator("#action-dialog")).toContainText("Google HTTP 200 · gRPC 9");
  await expect(page.locator("#action-dialog img")).toHaveCount(0);
  await page.locator("#dialog-cancel").click();
  const download = page.waitForEvent("download");
  await page.locator("#export-requests").click();
  const exported = await fs.readFile(await (await download).path(), "utf8");
  expect(exported).not.toMatch(/BardStatusException|private synthetic prompt|UPSTREAM_ERROR_EXECUTED/);
  expect(opened).toBe(1);
});

test("new-user rejection remains observable without a local retry allowance or background generation", async ({ page }) => {
  const f = state.f;
  await f.admin("accounts/acc-1", { method: "PATCH", body: { enabled: false } });
  const normal = f.app.provider.openTurn;
  let opened = 0;
  let fail = true;
  const message = "com.google.assistant.boq.bard.application.utils.BardStatusException: Before proceeding, please accept our terms of service.";
  f.app.provider.openTurn = (...args) => {
    opened++;
    return fail
      ? {
          events: { async *[Symbol.asyncIterator]() { yield { type: "end", httpStatus: 200, grpcStatus: 9 }; } },
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 9, ended: true, receivedBytes: 123, grpcMessage: message }),
          cancel() {},
        }
      : normal(...args);
  };
  await login(page, f);
  await route(page, "accounts");
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(page.locator("#account-drawer")).toBeVisible();
  const modelState = () => page.locator('#account-drawer [data-account-model-states="acc-0"] [data-provider-model="gemini-neon"]');
  await expect(modelState()).toHaveAttribute("data-provider-state", "unverified");
  expect(opened).toBe(0);
  const body = { model: "gemini-neon", messages: [{ role: "user", content: "Synthetic first-user check" }] };
  const response = await f.api("/v1/chat/completions", { method: "POST", body });
  expect(response.status).toBe(502);
  await response.text();
  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();
  await route(page, "overview");
  await route(page, "accounts");
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(modelState()).toHaveAttribute("data-provider-state", "rejected");
  await expect(page.locator('#account-drawer [data-account-upstream-error="acc-0"] [data-upstream-message]')).toHaveText(message);
  const allow = () => page.locator('[data-action="provider-retry"][data-id="acc-0"][data-model="gemini-neon"]');
  await expect(allow()).toHaveCount(0);
  const retired = await f.admin("accounts/acc-0/provider-retry", { method: "POST", body: { model: "gemini-neon" } });
  expect(retired.status).toBe(404);
  await retired.text();
  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();
  await route(page, "overview");
  await route(page, "accounts");
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(modelState()).toHaveAttribute("data-provider-state", "rejected");
  expect(opened).toBe(1);
  await expect(page.locator('#account-drawer [data-account-upstream-error="acc-0"] [data-upstream-message]')).toHaveText(message);
  fail = false;
  const next = await f.api("/v1/chat/completions", { method: "POST", body });
  expect(next.status).toBe(200);
  await next.text();
  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();
  await route(page, "overview");
  await route(page, "accounts");
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(modelState()).toHaveAttribute("data-provider-state", "verified");
  expect(opened).toBe(2);
  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();
  await page.locator("#lang-zh-HK").click();
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(modelState()).toContainText("曾成功驗證");
  await page.keyboard.press("Escape");
});

test("HTTP2 reset code is distinct from gRPC status in admin and does not imply quota or tool execution", async ({ page }) => {
  const f = state.f;
  let opened = 0;
  f.app.provider.openTurn = () => {
    opened++;
    return {
      events: { async *[Symbol.asyncIterator]() { throw Object.assign(Error("SYNTHETIC_PRIVATE_TRANSPORT_DETAIL"), { code: "NATIVE_STREAM_RESET" }); } },
      getSafeStatus: () => ({ httpStatus: 200, grpcStatus: null, http2ResetCode: 8, ended: false, receivedBytes: 100 }),
      cancel() {},
    };
  };
  const response = await f.api("/v1/chat/completions", {
    method: "POST",
    body: { model: "gemini-neon", messages: [{ role: "user", content: "Synthetic request" }], stream: true },
  });
  expect(response.status).toBe(422);
  const requestId = response.headers.get("x-request-id");
  const error = (await response.json()).error;
  expect(error.code).toBe("GENERATION_FAILED");
  expect(error.upstream_code).toBe("NATIVE_STREAM_RESET");
  await login(page, f);
  await route(page, "accounts");
  const erroredId = (await (await f.admin("accounts")).json()).accounts.find((a) => a.lastError).id;
  await page.locator(`[data-account-card="${erroredId}"] [data-action="open-drawer"]`).click();
  await expect(page.locator("#account-drawer [data-account-upstream-error] [data-http2-reset]")).toContainText("HTTP/2 RST_STREAM 8");
  await expect(page.locator("#account-drawer [data-account-upstream-error]")).toContainText("gRPC —");
  await expect(page.locator("#account-drawer [data-account-upstream-error]")).toContainText("Google did not return an error message.");
  await expect(page.locator("body")).not.toContainText("SYNTHETIC_PRIVATE_TRANSPORT_DETAIL");
  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();
  await route(page, "requests");
  await page.locator(`[data-request-id="${requestId}"]`).click();
  await expect(page.locator("#action-dialog [data-http2-reset]")).toContainText("HTTP/2 RST_STREAM 8");
  await expect(page.locator("#action-dialog")).toContainText("not gRPC status");
  expect(opened).toBe(1);
});

test("overview and account drawer render bilingual metadata-only model telemetry without prompt leakage or overflow", async ({ page }) => {
  const f = state.f;
  f.app.provider.runTurn = async (_acc, canonical, emit) => {
    if (canonical.model === "gemini-neon") {
      throw Object.assign(new Error("SOFT_ERR_SECRET"), {
        code: "NATIVE_SOFT_ERROR_RESPONSE",
        status: 502,
      });
    }
    const content = "SECRET_BROWSER_OUTPUT";
    const calls = [{ id: "c1", name: "lookup", arguments: "{\"k\":\"SECRET_BROWSER_ARG\"}" }];
    emit({ type: "delta", text: content });
    return { content, calls, nativeEvidence: { modelCompleted: true } };
  };

  const okRes = await f.api("/v1/chat/completions", {
    method: "POST",
    body: {
      model: "gemini-helium",
      messages: [{ role: "user", content: "SECRET_BROWSER_PROMPT_1" }],
    },
  });
  expect(okRes.status).toBe(200);
  await okRes.text();

  const errRes = await f.api("/v1/chat/completions", {
    method: "POST",
    body: {
      model: "gemini-neon",
      messages: [{ role: "user", content: "SECRET_BROWSER_PROMPT_2" }],
    },
  });
  expect(errRes.status).toBe(502);
  await errRes.text();

  await login(page, f);
  await route(page, "overview");

  const panel = page.locator("#overview-model-telemetry");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Model Traffic & Reliability");
  await expect(panel).toContainText("Metadata only · Zero prompt logging");
  const hydrogenCard = panel.locator('[data-telemetry-model="gemini-helium"]');
  await expect(hydrogenCard).toContainText("1/1 ok");
  const argonCard = panel.locator('[data-telemetry-model="gemini-neon"]');
  await expect(argonCard).toContainText("Soft error");
  await expect(argonCard).toContainText("1");
  const panelText = await panel.textContent();
  expect(panelText).not.toMatch(/SECRET_BROWSER_PROMPT|SECRET_BROWSER_OUTPUT|SECRET_BROWSER_ARG|SOFT_ERR_SECRET/);

  // Verify light + dark theme desktop & mobile zero overflow.
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 860 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.locator("#theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.locator("#lang-zh-HK").click();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-HK");
  await expect(panel).toContainText("模型流量與穩定性分佈");
  await expect(panel).toContainText("僅統計中繼資料 · 零提示詞日誌");
  await expect(panel).toContainText("軟錯誤");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.setViewportSize({ width: 1440, height: 900 });
  await route(page, "accounts");
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  const drawer = page.locator("#account-drawer");
  const drawerTelemetry = drawer.locator('[data-account-model-telemetry="acc-0"]');
  await expect(drawerTelemetry).toBeVisible();
  await expect(drawerTelemetry).toContainText("各模型流量與錯誤分佈");
  await expect(drawerTelemetry).toContainText("gemini-helium");
  await expect(drawerTelemetry).toContainText("軟錯誤");
  expect(await drawerTelemetry.textContent()).not.toMatch(/SECRET_BROWSER/);

  // Scroll drawer body and confirm re-render on in-drawer action preserves scrollTop and focus.
  const drawerTestBtn = drawer.locator('[data-action="test-model"][data-id="acc-0"][data-model="gemini-helium"]');
  await drawerTestBtn.focus();
  // Scroll the models section into view (not to the very bottom): the focused Test button must
  // stay visible, so the preserved scrollTop must come through unchanged.
  await page.evaluate(() => {
    const body = document.getElementById("drawer-body");
    const button = document.querySelector('#account-drawer [data-action="test-model"][data-id="acc-0"][data-model="gemini-helium"]');
    body.scrollTop += button.getBoundingClientRect().top - body.getBoundingClientRect().top - 40;
  });
  const scrollBefore = await page.evaluate(() => document.getElementById("drawer-body").scrollTop);
  expect(scrollBefore).toBeGreaterThan(60);
  await page.keyboard.press("Enter");
  await expect(drawerTestBtn).toBeEnabled();
  await expect(drawerTestBtn).toBeFocused();
  expect(await page.evaluate(() => document.getElementById("drawer-body").scrollTop)).toBe(scrollBefore);

  await page.locator("#drawer-close").click();
  await expect(drawer).toBeHidden();
  await page.locator("#lang-en").click();
  await page.locator('[data-account-card="acc-0"] [data-action="open-drawer"]').click();
  await expect(drawerTelemetry).toContainText("Per-Model Traffic & Errors");
  await page.locator("#drawer-close").click();
  await expect(drawer).toBeHidden();
});

test("drawer aria-expanded symmetry, dialog focus protection during bulk poll, model test focus retention, and deep-link Back sync", async ({ page }) => {
  const f = state.f;
  const accounts = [
    {
      id: "acc-0",
      label: "Primary account",
      enabled: true,
      authenticationStatus: "signed_in",
      status: "ready",
      routingAllowed: true,
      requests: 3,
      failures: 0,
      inFlight: 0,
      modelStates: { "gemini-neon": { state: "unverified" } },
    },
    {
      id: "acc-1",
      label: "Backup account",
      enabled: true,
      authenticationStatus: "signed_in",
      status: "ready",
      routingAllowed: true,
      requests: 1,
      failures: 0,
      inFlight: 0,
      modelStates: { "gemini-neon": { state: "unverified" } },
    },
  ];

  await page.route("**/admin/api/accounts", (r) => {
    if (r.request().method() !== "GET") return r.continue();
    return r.fulfill({ json: { accounts } });
  });

  const poll = createGate();
  await page.route("**/admin/api/accounts/quota-refresh", async (r) => {
    if (r.request().method() !== "POST") return r.continue();
    return r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        job: {
          id: "job-dialog-safe",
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
  await page.route("**/admin/api/accounts/quota-refresh/job-dialog-safe", async (r) => {
    poll.markSeen();
    await poll.gate;
    return r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        job: {
          id: "job-dialog-safe",
          status: "completed",
          total: 2,
          completed: 2,
          updated: 2,
          missing: 0,
          failed: 0,
          skipped: 0,
          results: [
            { accountId: "acc-0", status: "updated", quota: makeQuota(55, 20) },
            { accountId: "acc-1", status: "updated", quota: makeQuota(20, 40) },
          ],
        },
      }),
    });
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

  await login(page, f);

  const card0 = page.locator('[data-account-card="acc-0"]');
  const opener0 = card0.locator('[data-action="open-drawer"]');
  const card1 = page.locator('[data-account-card="acc-1"]');
  const opener1 = card1.locator('[data-action="open-drawer"]');

  await opener0.click();
  await expect(page.locator("#account-drawer")).toBeVisible();
  await expect(card0).toHaveClass(/is-selected/);
  await expect(opener0).toHaveAttribute("aria-expanded", "true");
  await expect(page).toHaveURL(/#accounts\?account=acc-0$/);

  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();
  await expect(card0).not.toHaveClass(/is-selected/);
  await expect(opener0).toHaveAttribute("aria-expanded", "false");
  await expect(opener0).toBeFocused();
  await expect(page).toHaveURL(/#accounts$/);

  await opener1.click();
  await expect(page.locator("#account-drawer")).toBeVisible();
  await expect(page).toHaveURL(/#accounts\?account=acc-1$/);
  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();
  await expect(page).toHaveURL(/#accounts$/);

  await page.locator("#refresh-all").click();
  await opener0.click();
  await expect(page.locator("#account-drawer")).toBeVisible();
  await page.locator("#drawer-rename").click();
  const labelInput = page.locator("#dialog-label");
  await expect(labelInput).toBeVisible();
  await labelInput.fill("Protected rename draft");
  await expect(labelInput).toBeFocused();

  await poll.seen;
  poll.release();
  await expect(page.locator('#account-drawer .account-quota[data-quota="acc-0"]')).toContainText("55%");
  await expect(page.locator("#drawer-raw-paths-acc-0")).toContainText("getUsageInfo.3[0]");
  await expect(labelInput).toBeFocused();
  await expect(labelInput).toHaveValue("Protected rename draft");
  await page.locator("#dialog-cancel").click();
  await expect(page.locator("#drawer-rename")).toBeFocused();

  const drawerTestBtn = page.locator('#account-drawer [data-action="test-model"][data-id="acc-0"][data-model="gemini-neon"]');
  await drawerTestBtn.focus();
  await page.keyboard.press("Enter");
  await modelTest.seen;
  await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe("account-drawer");
  modelTest.release();
  await expect(drawerTestBtn).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();
  await expect(page).toHaveURL(/#accounts$/);

  await page.evaluate(() => { location.hash = "accounts?account=acc-1&model=gemini-neon"; });
  await expect(page.locator("#account-drawer")).toBeVisible();
  await expect(page.locator("#account-drawer")).toContainText("Backup account");
  await expect(card1).toHaveClass(/is-selected/);
  await expect(opener1).toHaveAttribute("aria-expanded", "true");

  await page.goBack();
  await expect(page.locator("#account-drawer")).toBeHidden();
  expect(await page.evaluate(() => document.getElementById("app").inert)).toBe(false);
  await expect(opener1).toHaveAttribute("aria-expanded", "false");

  await page.goForward();
  await expect(page.locator("#account-drawer")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#account-drawer")).toBeHidden();
  await expect(page).toHaveURL(/#accounts$/);
  await expect(opener1).toBeFocused();

  await page.reload();
  await expect(page.locator('[data-page="accounts"]')).toBeVisible();
  await expect(page.locator("#account-drawer")).toBeHidden();
  expect(await page.evaluate(() => document.getElementById("app").inert)).toBe(false);

  await page.evaluate(() => { location.hash = "settings?account=acc-0"; });
  await expect(page.locator('[data-page="settings"]')).toBeVisible();
  await expect(page.locator("#account-drawer")).toBeHidden();
  expect(await page.evaluate(() => document.getElementById("app").inert)).toBe(false);
  await expect(page.locator("#page-title")).toBeFocused();

  await page.evaluate(() => { location.hash = "keys?account=acc-0"; });
  await expect(page.locator('[data-page="keys"]')).toBeVisible();
  await expect(page.locator("#account-drawer")).toBeHidden();
  expect(await page.evaluate(() => document.getElementById("app").inert)).toBe(false);

  expect(f.seen).toHaveLength(0);
});
