// Synthetic-only: verifies per-account OAuth client binding without any Google traffic.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../src/gateway/state.mjs";
import { Accounts } from "../src/gateway/accounts.mjs";

const PROFILE = {
  context: 2,
  enableFst: true,
  clientId: "111111111-profile.apps.googleusercontent.com",
  clientSecret: "profile-secret",
  scopes: ["https://www.googleapis.com/auth/assistant", "https://www.googleapis.com/auth/cloud-platform"],
};
const BOUND = {
  clientId: "839509190550-bound.apps.googleusercontent.com",
  clientSecret: "bound-secret",
};

function makeStore() {
  const directory = fs.mkdtempSync(
    path.join(process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()), "oauth-client-fixture-"),
  );
  const store = new StateStore({ directory });
  store.data.profile = { ...PROFILE };
  store.save();
  return store;
}

function makeAccounts(store, { loginConfigs, refreshConfigs, grantedScope }) {
  return new Accounts(store, {
    login: async (config) => {
      loginConfigs.push(config);
      const tokens = {
        accessToken: "synthetic-access",
        refreshToken: "synthetic-refresh",
        expiresInSeconds: 3600,
        ...(grantedScope ? { scope: grantedScope } : {}),
      };
      return {
        authorizationUrl: "https://accounts.google.com/o/oauth2/auth?state=synthetic",
        completeCallbackUrl: async () => tokens,
        close: () => {},
        done: Promise.resolve(tokens),
      };
    },
    refresh: async (config, refreshToken) => {
      refreshConfigs.push({ config, refreshToken });
      return { accessToken: "synthetic-access-2", expiresInSeconds: 3600 };
    },
    identify: async () => ({ email: "bound@example.invalid", subject: "synthetic-subject" }),
    termsAccept: async () => ({ acceptedAt: new Date().toISOString(), version: 1 }),
  });
}

const tick = () => new Promise((r) => setTimeout(r, 20));

test("default sign-in keeps using the shared profile client", async () => {
  const store = makeStore();
  const loginConfigs = [], refreshConfigs = [];
  const accounts = makeAccounts(store, { loginConfigs, refreshConfigs });
  await accounts.beginLogin("shared");
  await tick();
  assert.equal(loginConfigs.length, 1);
  assert.equal(loginConfigs[0].clientId, PROFILE.clientId);
  assert.equal(loginConfigs[0].clientSecret, PROFILE.clientSecret);
  assert.deepEqual(loginConfigs[0].refreshScopes, PROFILE.scopes);
  const account = store.data.accounts[0];
  assert.equal(account.oauthClient, undefined, "no binding stored for the default flow");
});

test("custom client binding is used for sign-in, persisted, and reused on refresh", async () => {
  const store = makeStore();
  const loginConfigs = [], refreshConfigs = [];
  const accounts = makeAccounts(store, { loginConfigs, refreshConfigs });
  await accounts.beginLogin("bound", { oauthClient: BOUND });
  await tick();
  assert.equal(loginConfigs[0].clientId, BOUND.clientId);
  assert.equal(loginConfigs[0].clientSecret, BOUND.clientSecret);

  const account = store.data.accounts[0];
  assert.deepEqual(account.oauthClient, BOUND);
  // The secret must never be exposed through the admin list projection.
  const listed = accounts.list().find((a) => a.id === account.id);
  assert.equal(listed.oauthClientBound, true);
  assert.equal(JSON.stringify(listed).includes("bound-secret"), false);

  await accounts.getValidAccessToken(account.id, { forceRefresh: true });
  assert.equal(refreshConfigs.at(-1).config.clientId, BOUND.clientId);
  assert.equal(refreshConfigs.at(-1).config.clientSecret, BOUND.clientSecret);
});

test("narrower granted scopes replace the profile list for later refreshes", async () => {
  const store = makeStore();
  const loginConfigs = [], refreshConfigs = [];
  const granted = "openid https://www.googleapis.com/auth/assistant";
  const accounts = makeAccounts(store, { loginConfigs, refreshConfigs, grantedScope: granted });
  await accounts.beginLogin("scoped", { oauthClient: BOUND });
  await tick();
  const account = store.data.accounts[0];
  assert.deepEqual(account.grantedScopes, granted.split(" "));
  await accounts.getValidAccessToken(account.id, { forceRefresh: true });
  assert.deepEqual(refreshConfigs.at(-1).config.refreshScopes, granted.split(" "));
});

test("malformed custom clients are rejected before any listener starts", async () => {
  const store = makeStore();
  const loginConfigs = [], refreshConfigs = [];
  const accounts = makeAccounts(store, { loginConfigs, refreshConfigs });
  for (const bad of [
    null,
    [],
    { clientId: "not-a-client" },
    { clientId: BOUND.clientId, clientSecret: "" },
    { clientId: BOUND.clientId, clientSecret: "x", extra: 1 },
  ]) {
    await assert.rejects(
      accounts.beginLogin(undefined, { oauthClient: bad }),
      (e) => e.code === "INVALID_OAUTH_CLIENT",
      JSON.stringify(bad),
    );
  }
  assert.equal(loginConfigs.length, 0);
});

test("a bound desktop client records the desktop request-metadata client type", async () => {
  const store = makeStore();
  const loginConfigs = [], refreshConfigs = [];
  const accounts = makeAccounts(store, { loginConfigs, refreshConfigs });
  // Default sign-in keeps the mobile client type the gateway always used.
  const shared = accounts.clientTypeFor(undefined);
  assert.equal(shared, 21);
  await accounts.beginLogin("desktop", { oauthClient: BOUND });
  await tick();
  const account = store.data.accounts[0];
  assert.equal(account.clientType, 1);
  assert.equal(accounts.clientTypeFor(account.id), 1);
  // Unknown or removed accounts fall back to the historical mobile type.
  assert.equal(accounts.clientTypeFor("acc_missing"), 21);
  // A binding written before the field existed is treated as the desktop family.
  delete account.clientType;
  assert.equal(accounts.clientTypeFor(account.id), 1);
});

test("terms acceptance uses the account's own client type", async () => {
  const store = makeStore();
  const loginConfigs = [], refreshConfigs = [], termCalls = [];
  const accounts = new Accounts(store, {
    login: async (config) => {
      loginConfigs.push(config);
      const tokens = { accessToken: "synthetic-access", refreshToken: "synthetic-refresh", expiresInSeconds: 3600 };
      return { authorizationUrl: "https://accounts.google.com/o/oauth2/auth?state=s", close: () => {}, done: Promise.resolve(tokens) };
    },
    refresh: async (config, refreshToken) => { refreshConfigs.push({ config, refreshToken }); return { accessToken: "synthetic-access-2", expiresInSeconds: 3600 }; },
    identify: async () => ({ email: "desktop@example.invalid", subject: "synthetic-subject-2" }),
    termsAccept: async (token, options) => {
      termCalls.push(options?.clientType);
      return { status: "accepted", version: 9, legacyVersion: 9, acceptedAt: new Date().toISOString() };
    },
  });
  await accounts.beginLogin("desktop-terms", { oauthClient: BOUND });
  await tick();
  const account = store.data.accounts[0];
  await accounts.acceptTerms(account.id, { confirmed: true });
  assert.deepEqual(termCalls, [1], "desktop client type must reach the terms RPC");
});
