import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { StateStore } from "../../src/gateway/state.mjs";

export const stateModuleUrl = pathToFileURL(
  path.resolve(import.meta.dirname, "../../src/gateway/state.mjs"),
).href;

export const root = () =>
  fs.mkdtempSync(
    path.join(
      process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()),
      "gateway-fixture-",
    ),
  );

export function storeFor(t, opts = {}) {
  const directory = root();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return new StateStore({
    directory,
    adminPassword: "fixture-password-not-real",
    ...opts,
  });
}

export const syntheticProfile = {
  context: 2,
  enableFst: true,
  clientId: "123456789-fixture.apps.googleusercontent.com",
  clientSecret: "synthetic-client-secret",
  scopes: ["https://www.googleapis.com/auth/assistant"],
};

export function runWorkerLock(dir) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      `
      import { parentPort, workerData } from "node:worker_threads";
      import { StateStore } from ${JSON.stringify(stateModuleUrl)};
      const store = new StateStore({ directory: workerData.dir });
      try {
        store.lock();
        store.unlock();
        parentPort.postMessage({ ok: true });
      } catch (error) {
        parentPort.postMessage({ ok: false, code: error?.code ?? null });
      }
      `,
      { eval: true, workerData: { dir } },
    );
    worker.once("message", resolve);
    worker.once("error", reject);
  });
}

export async function spawnLockHolder(t, args, readyMarker) {
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (c) => {
      out += c;
      if (out.includes(readyMarker)) resolve();
    });
    child.once("exit", (code) => reject(new Error(`holder exited early: ${code}`)));
  });
  return child;
}

export function fakeAccounts() {
  const list = [
    { id: "a", enabled: true, status: "ready" },
    { id: "b", enabled: true, status: "ready" },
  ];
  return {
    list: () => list.map((v) => ({ ...v })),
    invalidate(id) {
      list.find((v) => v.id === id).status = "auth_error";
    },
  };
}
