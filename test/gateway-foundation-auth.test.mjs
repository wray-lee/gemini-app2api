import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { StateStore, DEFAULT_OAUTH_PROFILE } from "../src/gateway/state.mjs";
import { Security, LOGIN_MAX_ATTEMPTS, LOGIN_MAX_TRACKED_ADDRESSES } from "../src/gateway/security.mjs";
import { Accounts } from "../src/gateway/accounts.mjs";
import { root, storeFor, syntheticProfile, stateModuleUrl, runWorkerLock, spawnLockHolder } from "./helpers/gateway-foundation-helpers.mjs";

test("new state is private, atomic, idempotent; old config never read", async (t) => {
  const s = storeFor(t);
  assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(s.directory).mode & 0o777, 0o700);
  s.updateSettings({ maxConcurrent: 4 });
  const before = fs.readFileSync(s.file);
  const again = new StateStore({ directory: s.directory, adminPassword: "not-the-original-password" });
  assert.deepEqual(fs.readFileSync(s.file), before);
  assert.equal(again.settings().maxConcurrent, 4);
  assert.equal(await again.verifyPassword("fixture-password-not-real"), true);
  assert.equal(await again.verifyPassword("not-the-original-password"), false);
  assert.throws(() => s.updateSettings({ host: "0.0.0.0" }), (e) => e.code === "UNSUPPORTED_SETTING");
  assert.throws(() => s.updateSettings({ maxConcurrent: 0 }));
});

test("missing admin password creates local state without a generated default credential", async (t) => {
  const store = storeFor(t, { adminPassword: "" });
  assert.equal(store.data.admin, null);
  assert.equal(store.runtimeAdminRequired, false);
  assert.equal(await store.verifyPassword("any-default-password"), false);
  assert.equal(fs.existsSync(path.join(store.directory, "state.json")), true);
});

test("state rejects symlink/hardlink and unsafe permissions", (t) => {
  const s = storeFor(t), other = path.join(s.directory, "other");
  fs.linkSync(s.file, other);
  assert.throws(() => new StateStore({ directory: s.directory }), (e) => e.code === "UNSAFE_STATE_PERMISSIONS");
  fs.unlinkSync(other);
  fs.chmodSync(s.file, 0o644);
  assert.throws(() => new StateStore({ directory: s.directory }), (e) => e.code === "UNSAFE_STATE_PERMISSIONS");
});

test("runtime lock is exclusive and released normally", (t) => {
  const s = storeFor(t), other = new StateStore({ directory: s.directory });
  s.lock();
  assert.throws(() => other.lock(), (e) => e.code === "STATE_IN_USE");
  s.unlock();
  other.lock();
  other.unlock();
});

test("API keys are copyable from local 0600 state via revealKey, hashed for lookup, revocable and backward-compatible with hash-only records", (t) => {
  const s = storeFor(t), key = s.createKey("fixture"), other = s.createKey("remaining client");
  assert.equal(key.copyable, true);
  assert.match(key.preview, /^gsk_.+••••••/);
  assert.equal(fs.readFileSync(s.file, "utf8").includes(key.key), true);
  assert.equal(fs.statSync(s.file).mode & 0o077, 0);
  assert.doesNotMatch(JSON.stringify(s.listKeys()), /"hash"|"key"/);
  assert.deepEqual(s.revealKey(key.id), { id: key.id, label: "fixture", key: key.key });
  assert.equal(s.authenticate(key.key).id, key.id);
  assert.equal(s.authenticate("fixture-password-not-real"), null);
  s.revokeKey(key.id);
  assert.equal(s.authenticate(key.key), null);
  assert.equal(fs.readFileSync(s.file, "utf8").includes(key.key), false);
  assert.throws(() => s.revealKey(key.id), (e) => e.code === "KEY_NOT_FOUND" && e.status === 404);
  assert.deepEqual(s.listKeys().map((k) => k.id), [other.id]);
  assert.equal(s.authenticate(other.key).id, other.id);

  // Legacy hash-only key record (created before persisted copyable key support)
  const legacyCreated = s.createKey("legacy client");
  delete s.data.keys.find((k) => k.id === legacyCreated.id).key;
  s.save();

  const restarted = new StateStore({ directory: s.directory });
  assert.equal(restarted.authenticate(key.key), null);
  assert.equal(restarted.authenticate(other.key).id, other.id);
  assert.equal(restarted.authenticate(legacyCreated.key).id, legacyCreated.id);
  assert.deepEqual(restarted.revealKey(other.id), { id: other.id, label: "remaining client", key: other.key });
  assert.throws(() => restarted.revealKey(legacyCreated.id), (e) => e.code === "KEY_SECRET_UNAVAILABLE" && e.status === 409);
  const listed = restarted.listKeys();
  assert.deepEqual(listed.map((k) => k.id), [other.id, legacyCreated.id]);
  assert.equal(listed[0].copyable, true);
  assert.equal(listed[0].preview, other.preview);
  assert.equal(listed[1].copyable, false);
  assert.equal(listed[1].preview, null);
  assert.doesNotMatch(JSON.stringify(listed), /"hash"|"key"/);
});

test("admin cookie csrf origin logout expiry and throttling", async (t) => {
  const s = storeFor(t);
  let now = 1000;
  const auth = new Security(s, { now: () => now });
  const login = await auth.login("fixture-password-not-real", "fixture-ip");
  const req = {
    headers: {
      cookie: auth.cookie(login.token).split(";")[0],
      origin: "http://127.0.0.1:1234",
      "x-csrf-token": login.csrf,
    },
  };
  assert.ok(auth.requireMutation(req, req.headers.origin));
  assert.throws(
    () => auth.requireMutation({ ...req, headers: { ...req.headers, origin: "https://evil.invalid" } }, req.headers.origin),
    (e) => e.code === "ORIGIN_REJECTED",
  );
  assert.throws(
    () => auth.requireMutation({ ...req, headers: { ...req.headers, "x-csrf-token": "no" } }, req.headers.origin),
    (e) => e.code === "CSRF_REJECTED",
  );
  auth.logout(auth.requireAdmin(req));
  assert.equal(auth.session(req), null);
  for (let i = 0; i < 8; i++) await assert.rejects(() => auth.login("wrong", "attacker"));
  await assert.rejects(() => auth.login("fixture-password-not-real", "attacker"), (e) => e.code === "LOGIN_RATE_LIMITED");
  now += 61000;
  assert.ok(await auth.login("fixture-password-not-real", "attacker"));
});

// Stubbed store: hundreds of failures through the real store would spend the whole
// test in scrypt and test nothing about the throttle state machine.
const failingLoginStore = {
  runtimeAdminRequired: true,
  verifyRuntimePassword: async (value) => value === "fixture-password-not-real",
};
const floodFailingLogins = async (auth, prefix, count) => {
  for (let i = 0; i < count; i++) {
    await assert.rejects(() => auth.login("wrong", `${prefix}-${i}`), { code: "INVALID_ADMIN_LOGIN" });
  }
};

test("saturated login attempt tracking never locks out an unrelated address", async () => {
  let now = 1000;
  const auth = new Security(failingLoginStore, { now: () => now });
  const cap = LOGIN_MAX_TRACKED_ADDRESSES;

  await floodFailingLogins(auth, "attacker", cap * 2);
  assert.ok(auth.attempts.size <= cap);
  // The table is saturated, yet neither a new address nor the correct password is refused.
  assert.ok((await auth.login("fixture-password-not-real", "legit-admin")).token);

  // Interleave the flood so the counter only survives when eviction follows the
  // most recent failure: cap/2 new addresses between the halves, cap/2 after the
  // 8th failure. A first-sight (FIFO) table drops it right at the last insert.
  for (let i = 0; i < 4; i++) await assert.rejects(() => auth.login("wrong", "sustained"), { code: "INVALID_ADMIN_LOGIN" });
  await floodFailingLogins(auth, "between", Math.floor(cap / 2));
  for (let i = 0; i < 4; i++) await assert.rejects(() => auth.login("wrong", "sustained"), { code: "INVALID_ADMIN_LOGIN" });
  await floodFailingLogins(auth, "after", Math.floor(cap / 2));
  assert.equal(auth.attempts.get("sustained")?.count, 8);
  await assert.rejects(() => auth.login("wrong", "sustained"), { code: "LOGIN_RATE_LIMITED" });
  await assert.rejects(() => auth.login("fixture-password-not-real", "sustained"), { code: "LOGIN_RATE_LIMITED" });
  now += 60001;
  assert.ok((await auth.login("fixture-password-not-real", "sustained")).token);
});

test("concurrent admin login guesses share one per-address budget", async () => {
  let derivations = 0;
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  const auth = new Security(
    {
      runtimeAdminRequired: true,
      verifyRuntimePassword: async () => { derivations++; await barrier; return false; },
    },
    { now: () => 1000 },
  );

  const results = Promise.allSettled(Array.from({ length: 20 }, () => auth.login("wrong", "1.2.3.4")));
  assert.equal(derivations, LOGIN_MAX_ATTEMPTS);
  assert.equal(auth.attempts.get("1.2.3.4")?.count, LOGIN_MAX_ATTEMPTS);
  release();
  const codes = (await results).map((settled) => settled.reason.code);
  assert.equal(codes.filter((c) => c === "INVALID_ADMIN_LOGIN").length, LOGIN_MAX_ATTEMPTS);
  assert.equal(codes.filter((c) => c === "LOGIN_RATE_LIMITED").length, 20 - LOGIN_MAX_ATTEMPTS);
  assert.equal(auth.attempts.get("1.2.3.4")?.count, LOGIN_MAX_ATTEMPTS);
});

test("a throttled address keeps its login budget while it keeps hammering", async () => {
  let now = 1000;
  const auth = new Security(failingLoginStore, { now: () => now });
  const cap = LOGIN_MAX_TRACKED_ADDRESSES;
  for (let i = 0; i < 8; i++) await assert.rejects(() => auth.login("wrong", "sustained"), { code: "INVALID_ADMIN_LOGIN" });
  assert.equal(auth.attempts.size, 1);
  await floodFailingLogins(auth, "noise", Math.floor(cap / 2));
  await assert.rejects(() => auth.login("wrong", "sustained"), { code: "LOGIN_RATE_LIMITED" });
  await floodFailingLogins(auth, "noise-2", Math.floor(cap / 2));
  assert.equal(auth.attempts.get("sustained")?.count, 8);
  await assert.rejects(() => auth.login("wrong", "sustained"), { code: "LOGIN_RATE_LIMITED" });
  await assert.rejects(() => auth.login("fixture-password-not-real", "sustained"), { code: "LOGIN_RATE_LIMITED" });
  now += 60001;
  assert.ok((await auth.login("fixture-password-not-real", "sustained")).token);
});

test("valid admin logins do not self-lockout, reset prior failed counts, and session() skips stale duplicate cookies", async (t) => {
  const s = storeFor(t);
  let now = 5000;
  const auth = new Security(s, { now: () => now });
  for (let i = 0; i < 12; i++) assert.ok((await auth.login("fixture-password-not-real", "legit-admin")).token);
  assert.equal(auth.attempts.has("legit-admin"), false);

  for (let i = 0; i < 7; i++) await assert.rejects(() => auth.login("wrong-password", "mixed-ip"), { code: "INVALID_ADMIN_LOGIN" });
  assert.equal(auth.attempts.get("mixed-ip")?.count, 7);
  const valid = await auth.login("fixture-password-not-real", "mixed-ip");
  assert.equal(auth.attempts.has("mixed-ip"), false);
  for (let i = 0; i < 8; i++) await assert.rejects(() => auth.login("wrong-password", "mixed-ip"), { code: "INVALID_ADMIN_LOGIN" });
  await assert.rejects(() => auth.login("fixture-password-not-real", "mixed-ip"), { code: "LOGIN_RATE_LIMITED" });

  const validCookie = auth.cookie(valid.token).split(";")[0];
  const resolved = auth.session({
    headers: { cookie: `gateway_admin=stale_tossed_token; theme=dark; ${validCookie}; gateway_admin=another_stale` },
  });
  assert.ok(resolved);
  assert.equal(resolved.token, valid.token);
  assert.equal(resolved.csrf, valid.csrf);
});

test("StateStore fences save() after unlock() with STATE_CLOSED until re-locked", (t) => {
  const s = storeFor(t);
  s.lock();
  s.updateSettings({ maxConcurrent: 6 });
  s.unlock();
  assert.throws(() => s.save(), (e) => e.code === "STATE_CLOSED" && e.status === 503);
  assert.throws(() => s.createKey("after-unlock"), (e) => e.code === "STATE_CLOSED" && e.status === 503);
  s.lock();
  const key = s.createKey("after-relock");
  assert.ok(key.id);
  s.unlock();
});

test("default OAuth profile enables fresh installs and heals legacy null-profile empty states cleanly", async (t) => {
  assert.equal(typeof DEFAULT_OAUTH_PROFILE, "object");
  const defaultStore = storeFor(t);
  assert.ok(
    defaultStore.data.profile === null ||
      (typeof defaultStore.data.profile?.clientId === "string" && defaultStore.data.profile.clientId.length > 0),
  );

  // Fresh install with populated defaultProfile persists it and allows login immediately.
  const fresh = storeFor(t, { defaultProfile: syntheticProfile });
  assert.deepEqual(fresh.data.profile, syntheticProfile);
  assert.deepEqual(JSON.parse(fs.readFileSync(fresh.file, "utf8")).profile, syntheticProfile);
  const freshAccounts = new Accounts(fresh, {
    login: async (cfg) => {
      assert.equal(cfg.clientId, syntheticProfile.clientId);
      assert.equal(cfg.clientSecret, syntheticProfile.clientSecret);
      assert.deepEqual(cfg.refreshScopes, syntheticProfile.scopes);
      return { authorizationUrl: "https://accounts.google.com/o/oauth2/auth?synthetic", done: new Promise(() => {}), close() {} };
    },
  });
  const loginFlow = await freshAccounts.beginLogin("zero-config");
  freshAccounts.cancelFlow(loginFlow.flowId);
  await freshAccounts.close();

  // Upgrade healing: legacy 0600 state with profile: null and empty accounts receives defaultProfile
  // in memory on passive open without mutating state.json bytes, and preserves API keys & settings.
  const legacy = storeFor(t, { defaultProfile: null });
  const createdKey = legacy.createKey("legacy-operator-key");
  legacy.updateSettings({ maxConcurrent: 5 });
  assert.equal(JSON.parse(fs.readFileSync(legacy.file, "utf8")).profile, null);
  const beforeUpgradeBytes = fs.readFileSync(legacy.file);

  const reopened = new StateStore({ directory: legacy.directory, defaultProfile: syntheticProfile });
  assert.deepEqual(reopened.data.profile, syntheticProfile);
  assert.deepEqual(fs.readFileSync(reopened.file), beforeUpgradeBytes);
  assert.equal(reopened.settings().maxConcurrent, 5);
  assert.equal(reopened.authenticate(createdKey.key).id, createdKey.id);

  reopened.updateSettings({ maxConcurrent: 6 });
  const persistedAfterSave = JSON.parse(fs.readFileSync(reopened.file, "utf8"));
  assert.deepEqual(persistedAfterSave.profile, syntheticProfile);
  assert.equal(persistedAfterSave.settings.maxConcurrent, 6);
  assert.equal(reopened.authenticate(createdKey.key).id, createdKey.id);

  // Custom profiles and non-empty account stores are never overwritten by defaultProfile.
  const customProfile = {
    context: 2,
    enableFst: true,
    clientId: "987654321-custom.apps.googleusercontent.com",
    clientSecret: "synthetic-custom-secret",
    scopes: ["openid", "email"],
  };
  const customStore = storeFor(t, { defaultProfile: syntheticProfile });
  customStore.importProfile(customProfile);
  assert.deepEqual(new StateStore({ directory: customStore.directory, defaultProfile: syntheticProfile }).data.profile, customProfile);

  const nonEmptyNull = storeFor(t, { defaultProfile: null });
  nonEmptyNull.data.accounts.push({ id: "acc-existing", label: "existing", enabled: true, status: "ready", refreshToken: "SYNTHETIC_REFRESH" });
  nonEmptyNull.save();
  assert.equal(new StateStore({ directory: nonEmptyNull.directory, defaultProfile: syntheticProfile }).data.profile, null);

  // Malformed non-empty defaultProfile fails fast rather than silently falling back to null.
  for (const invalidDefault of [
    { ...syntheticProfile, clientId: "bad-client-id" },
    { ...syntheticProfile, clientSecret: "" },
    { ...syntheticProfile, scopes: [] },
    { context: 2, enableFst: false, clientId: "", clientSecret: "", scopes: [] },
  ]) {
    const badDir = root();
    t.after(() => fs.rmSync(badDir, { recursive: true, force: true }));
    assert.throws(() => new StateStore({ directory: badDir, defaultProfile: invalidDefault }), (e) => e.code === "INVALID_OAUTH_PROFILE");
  }
});

test("runtime lock uses kernel directory locking across threads/processes, races safely, fails closed on unsafe locks, and preserves unlock ownership", async (t) => {
  const s = storeFor(t);
  const dir = s.directory;
  const other = new StateStore({ directory: dir });
  const lockFile = path.join(dir, "runtime.lock");

  // 1. Dead PID & same-PID (reused container PID) stale runtime.lock files are reclaimed and unlock leaves clean dir.
  const dead = spawnSync(process.execPath, ["-e", ""], { env: {} }).pid;
  fs.writeFileSync(lockFile, String(dead), { mode: 0o600 });
  s.lock();
  assert.equal(fs.readFileSync(lockFile, "utf8"), String(process.pid));
  s.unlock();
  assert.deepEqual(fs.readdirSync(dir), ["state.json"]);

  fs.writeFileSync(lockFile, String(process.pid), { mode: 0o600 });
  s.lock();
  assert.equal(fs.readFileSync(lockFile, "utf8"), String(process.pid));

  // 2. Worker thread cannot acquire the lock while main thread holds it, and can once released.
  assert.deepEqual(await runWorkerLock(dir), { ok: false, code: "STATE_IN_USE" });

  // 3. Stale/repeated unlock() never steals or deletes a later holder's runtime.lock.
  s.unlock();
  other.lock();
  const lockStat = fs.lstatSync(lockFile);
  s.unlock();
  assert.equal(fs.existsSync(lockFile), true);
  assert.equal(fs.lstatSync(lockFile).ino, lockStat.ino);
  assert.throws(() => new StateStore({ directory: dir }).lock(), (e) => e.code === "STATE_IN_USE");
  other.unlock();
  assert.deepEqual(await runWorkerLock(dir), { ok: true });

  // 4. Live external child holding StateStore.lock() blocks parent until SIGKILL, then parent auto-reclaims stale file.
  const holder = await spawnLockHolder(t, [
    "--input-type=module", "-e",
    `import { StateStore } from ${JSON.stringify(stateModuleUrl)};
     const st = new StateStore({ directory: process.argv[1] });
     st.lock(); process.stdout.write("LOCKED\\n"); setInterval(() => {}, 10000);`,
    dir,
  ], "LOCKED\n");
  assert.throws(() => s.lock(), (e) => e.code === "STATE_IN_USE");
  holder.kill("SIGKILL");
  await new Promise((resolve) => holder.once("exit", resolve));
  assert.equal(fs.existsSync(lockFile), true);
  s.lock(); s.unlock();
  assert.deepEqual(fs.readdirSync(dir), ["state.json"]);

  // 5. 4-way concurrent reclaim race on a stale runtime.lock yields exactly 1 winner and 3 STATE_IN_USE losers.
  fs.writeFileSync(lockFile, String(dead), { mode: 0o600 });
  const racers = Array.from({ length: 4 }, () =>
    spawn(
      process.execPath,
      [
        "--input-type=module", "-e",
        `import { StateStore } from ${JSON.stringify(stateModuleUrl)};
         const st = new StateStore({ directory: process.argv[1] });
         process.send({ type: "ready" });
         process.once("message", (msg) => {
           if (msg !== "go") return;
           try {
             st.lock();
             setInterval(() => {}, 60_000);
             process.send({ type: "result", ok: true, pid: process.pid });
           } catch (error) {
             process.send({ type: "result", ok: false, code: error?.code ?? null });
             process.exit(0);
           }
         });`,
        dir,
      ],
      { stdio: ["ignore", "pipe", "pipe", "ipc"] },
    ),
  );
  t.after(() => { for (const r of racers) try { r.kill("SIGKILL"); } catch {} });
  const results = await new Promise((resolve, reject) => {
    const out = [];
    let readyCount = 0;
    for (const r of racers) {
      r.on("message", (msg) => {
        if (msg?.type === "ready" && ++readyCount === racers.length) {
          for (const target of racers) target.send("go");
        } else if (msg?.type === "result") {
          out.push({ child: r, ...msg });
          if (out.length === racers.length) resolve(out);
        }
      });
      r.once("error", reject);
    }
  });
  const winners = results.filter((r) => r.ok), losers = results.filter((r) => !r.ok);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 3);
  assert.ok(losers.every((r) => r.code === "STATE_IN_USE"));
  assert.equal(fs.readFileSync(lockFile, "utf8"), String(winners[0].pid));
  winners[0].child.kill("SIGKILL");
  await new Promise((resolve) => winners[0].child.once("exit", resolve));
  s.lock(); s.unlock();

  // 6. Symlink, hardlink, permissive mode, oversized lock, and FIFO all fail closed without unlinking targets.
  const target = path.join(dir, "do-not-delete.txt");
  fs.writeFileSync(target, String(dead), { mode: 0o600 });
  for (const setup of [
    () => fs.symlinkSync(target, lockFile),
    () => fs.linkSync(target, lockFile),
    () => fs.writeFileSync(lockFile, String(dead), { mode: 0o644 }),
    () => fs.writeFileSync(lockFile, "1".repeat(100), { mode: 0o600 }),
  ]) {
    setup();
    assert.throws(() => s.lock(), (e) => e.code === "STATE_IN_USE");
    assert.equal(fs.existsSync(target), true);
    assert.equal(fs.existsSync(lockFile), true);
    fs.unlinkSync(lockFile);
  }
  fs.unlinkSync(target);

  const fifo = spawnSync("mkfifo", ["-m", "0600", lockFile]);
  if (fifo.status === 0) {
    const startedAt = Date.now();
    assert.throws(() => s.lock(), (e) => e.code === "STATE_IN_USE");
    assert.ok(Date.now() - startedAt < 1000, "FIFO lock must not block");
    assert.equal(fs.existsSync(lockFile), true);
    fs.unlinkSync(lockFile);
  }

  // 7. Missing or unusable kernel flock helper fails closed (STATE_LOCK_UNAVAILABLE) without PID fallback.
  const noHelper = new StateStore({ directory: dir, flockHelper: { command: "/nonexistent/flock-binary", args: [] } });
  assert.throws(() => noHelper.lock(), (e) => e.code === "STATE_LOCK_UNAVAILABLE" && e.status === 503);
  assert.equal(fs.existsSync(lockFile), false);
  const unsupportedHelper = new StateStore({ directory: dir, flockHelper: false });
  assert.throws(() => unsupportedHelper.lock(), (e) => e.code === "STATE_LOCK_UNAVAILABLE" && e.status === 503);
  assert.equal(fs.existsSync(lockFile), false);

  // 8. Live pre-flock legacy PID-only holder holding runtime.lock open blocks lock(); invalid PID content fails closed.
  const legacyHolder = await spawnLockHolder(t, [
    "-e",
    `const fs = require("node:fs");
     const fd = fs.openSync(process.argv[1], "wx", 0o600);
     fs.writeFileSync(fd, String(process.pid));
     process.stdout.write("LEGACY_LOCKED\\n");
     setInterval(() => {}, 10000);`,
    lockFile,
  ], "LEGACY_LOCKED\n");
  assert.throws(() => s.lock(), (e) => e.code === "STATE_IN_USE");
  assert.equal(fs.readFileSync(lockFile, "utf8"), String(legacyHolder.pid));
  legacyHolder.kill("SIGKILL");
  await new Promise((resolve) => legacyHolder.once("exit", resolve));
  s.lock(); s.unlock();

  for (const badContent of ["", "not-a-pid"]) {
    fs.writeFileSync(lockFile, badContent, { mode: 0o600 });
    assert.throws(() => s.lock(), (e) => e.code === "STATE_IN_USE");
    assert.equal(fs.existsSync(lockFile), true);
    fs.unlinkSync(lockFile);
  }

  // 9. In-lock inode replacement leaves the swapped runtime.lock untouched when unlock() runs.
  s.lock();
  const swapFile = path.join(dir, "runtime.lock.swap");
  fs.writeFileSync(swapFile, "99999", { mode: 0o600 });
  const replacedIno = fs.lstatSync(swapFile).ino;
  assert.notEqual(replacedIno, fs.lstatSync(lockFile).ino);
  fs.renameSync(swapFile, lockFile);
  s.unlock();
  assert.equal(fs.existsSync(lockFile), true);
  assert.equal(fs.lstatSync(lockFile).ino, replacedIno);
  fs.unlinkSync(lockFile);

  // 10. Repeated lock/unlock and failed attempts leak zero file descriptors and enforce O_CLOEXEC.
  const fdDir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  const countFds = () => (fs.existsSync(fdDir) ? fs.readdirSync(fdDir).length : null);
  const beforeFds = countFds();
  for (let i = 0; i < 10; i++) {
    s.lock();
    if (i === 0) {
      const heldFd = s.lockFd;
      assert.equal(Number.isInteger(heldFd) && heldFd > 2, true);
      const cloexec = spawnSync(
        process.execPath,
        ["-e", "try{require('fs').fstatSync(Number(process.argv[1]));process.exit(2)}catch(e){process.exit(e.code==='EBADF'?0:3)}", String(heldFd)],
        { stdio: "ignore" },
      );
      assert.equal(cloexec.status, 0, "dirFd must have O_CLOEXEC and not leak into child processes");
    }
    assert.throws(() => other.lock(), (e) => e.code === "STATE_IN_USE");
    assert.throws(() => noHelper.lock(), (e) => e.code === "STATE_LOCK_UNAVAILABLE");
    s.unlock();
  }
  const afterFds = countFds();
  if (beforeFds !== null) assert.equal(afterFds, beforeFds);
});
