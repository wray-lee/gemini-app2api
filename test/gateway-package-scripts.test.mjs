import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { sourceFiles, checkPackageScripts } from "../scripts/release-files.mjs";
import { runPublishAll } from "../scripts/publish-all.mjs";
import { runPublishMcpRegistry } from "../scripts/publish-mcp-registry.mjs";

test("every published npm script project path resolves inside the curated source", () => {
  const pkg = JSON.parse(
    fs.readFileSync(new URL("../package.json", import.meta.url)),
  );
  checkPackageScripts(pkg.scripts, sourceFiles());
  assert.equal(
    pkg.scripts["publish:mcp:registry"].includes("login"),
    false,
    "publish:mcp:registry must never force interactive login",
  );
  for (const name of [
    "test:native-consumer",
    "test:native-consumer-live",
    "test:native-consumer-research",
    "test:native-consumer-notify",
  ])
    assert.equal(pkg.scripts[name], undefined);
});
test("release check rejects missing literal and wildcard test targets", () => {
  assert.throws(
    () =>
      checkPackageScripts({ bad: "node test/private-only.test.mjs" }, [
        "test/public.test.mjs",
      ]),
    /Unshipped npm script target/,
  );
  assert.throws(
    () =>
      checkPackageScripts(
        { bad: "node --test native-wire/test/research-*.mjs" },
        ["native-wire/test/public.test.mjs"],
      ),
    /Unshipped npm script target/,
  );
  assert.doesNotThrow(() =>
    checkPackageScripts(
      { test: "node --test test/*.test.mjs", start: "node bin/gateway" },
      ["test/public.test.mjs", "bin/gateway"],
    ),
  );
});

test("publish:all skips already-published npm versions and runs all npm packages before ClawHub", async () => {
  const ran = [];
  const res = await runPublishAll({
    args: [],
    log: () => {},
    warn: () => {},
    fetchImpl: async (url) => ({
      status:
        String(url).includes("mcp-gemini-app") || String(url).includes("gemini-app-cli")
          ? 404
          : 200,
    }),
    runScript: (script) => {
      ran.push(script);
      return 0;
    },
  });
  assert.deepEqual(ran, ["publish:mcp", "publish:cli", "publish:openclaw:clawhub"]);
  assert.equal(res.publishedCount, 2);
  assert.equal(res.skippedCount, 4);
});

test("publish:mcp:registry fails fast before auth/publish when npm version is missing and never calls login", async () => {
  const calls = [];
  await assert.rejects(
    () =>
      runPublishMcpRegistry({
        log: () => {},
        fetchImpl: async (url) => {
          const s = String(url);
          if (s.includes("registry.modelcontextprotocol.io")) {
            return { status: 200, json: async () => ({ servers: [] }) };
          }
          if (s.endsWith("/latest")) {
            return { status: 200, json: async () => ({ version: "0.2.5" }) };
          }
          return { status: 404 };
        },
        execPublisher: (args) => {
          calls.push(args);
          return { status: 0, stdout: "", stderr: "" };
        },
      }),
    /NOT published on npm yet \(latest on npm: 0\.2\.5\)/,
  );
  assert.equal(calls.length, 0, "must not invoke mcp-publisher when npm tarball is missing");

  await runPublishMcpRegistry({
    log: () => {},
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.includes("registry.modelcontextprotocol.io")) {
        return { status: 200, json: async () => ({ servers: [] }) };
      }
      return { status: 200 };
    },
    execPublisher: (args) => {
      calls.push(args);
      return { status: 0, stdout: "ok\n", stderr: "" };
    },
  });
  assert.deepEqual(calls, [
    ["validate", "extensions/mcp/server.json"],
    ["wait-for-npm", "--timeout", "2m", "extensions/mcp/server.json"],
    ["publish", "--skip-existing", "extensions/mcp/server.json"],
  ]);
});
