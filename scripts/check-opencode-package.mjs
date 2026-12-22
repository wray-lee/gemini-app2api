import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildOpenCodePackage,
  traceOpenCodeRuntimeClosure,
  OPENCODE_BUILD_MARKER,
  OPENCODE_DOC_FILES,
} from './build-opencode-package.mjs';
import { root as defaultRepoRoot } from './release-files.mjs';

export async function verifyOpenCodePackageStaging({ baseRoot = defaultRepoRoot } = {}) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-gemini-app-check-'));
  try {
    const outDir = path.join(tempRoot, 'package');
    const packDir = path.join(tempRoot, 'pack');
    const built = buildOpenCodePackage({ baseRoot, outDir, packDir, clean: true, pack: true });
    assert.equal(built.built, true);
    assert.ok(built.tarball && fs.existsSync(built.tarball));

    const unpackDir = path.join(tempRoot, 'unpacked');
    fs.mkdirSync(unpackDir, { recursive: true });
    execFileSync('tar', ['-xzf', built.tarball, '-C', unpackDir], { stdio: 'ignore' });
    const pkgDir = path.join(unpackDir, 'package');

    const sourceMeta = JSON.parse(fs.readFileSync(path.join(baseRoot, 'extensions', 'opencode', 'package.json'), 'utf8'));
    assert.equal(sourceMeta.type, 'module');
    assert.equal(sourceMeta.main, './index.js');
    assert.deepEqual(sourceMeta.exports, {
      '.': './index.js',
      './server': './server.js',
    });
    const magpiePointer = JSON.parse(fs.readFileSync(path.join(baseRoot, 'magpie-plugin.json'), 'utf8'));
    assert.deepEqual(magpiePointer, { path: 'extensions/opencode' });

    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    assert.equal(pkg.name, 'opencode-gemini-app');
    assert.equal(pkg.version, sourceMeta.version);
    assert.equal(pkg.type, 'module');
    assert.deepEqual(pkg.dependencies, {});
    assert.equal(pkg.main, './extensions/opencode/index.js');
    assert.deepEqual(pkg.exports, {
      '.': './extensions/opencode/index.js',
      './server': './extensions/opencode/server.js',
    });
    assert.deepEqual(pkg.magpie, sourceMeta.magpie, 'unpacked magpie manifest must match extensions/opencode/package.json');
    assert.deepEqual(pkg.keywords, sourceMeta.keywords, 'unpacked keywords must match extensions/opencode/package.json');
    assert.deepEqual(pkg.repository, sourceMeta.repository, 'unpacked repository must match extensions/opencode/package.json');
    assert.equal(typeof pkg.magpie?.name, 'string');
    assert.ok(pkg.magpie.name.trim().length > 0 && Buffer.byteLength(pkg.magpie.name, 'utf8') <= 80);
    assert.match(pkg.magpie?.icon || '', /^https:\/\//);
    assert.equal(pkg.magpie?.maxConcurrency, 2);
    assert.equal(typeof pkg.magpie?.summary?.en, 'string');
    assert.ok(pkg.magpie.summary.en.trim().length > 0 && Buffer.byteLength(pkg.magpie.summary.en, 'utf8') <= 300);
    assert.equal(typeof pkg.magpie?.summary?.zh, 'string');
    assert.ok(pkg.magpie.summary.zh.trim().length > 0 && Buffer.byteLength(pkg.magpie.summary.zh, 'utf8') <= 300);
    for (const kw of ['opencode', 'opencode-plugin', 'magpie', 'magpie-plugin', 'magpie-provider']) {
      assert.ok(pkg.keywords.includes(kw), `unpacked keywords missing ${kw}`);
    }
    assert.equal(fs.existsSync(path.join(pkgDir, OPENCODE_BUILD_MARKER)), false, 'build marker must not leak into tarball');

    const expectedRuntime = traceOpenCodeRuntimeClosure({ baseRoot });
    const expectedFiles = new Set([
      'package.json',
      ...OPENCODE_DOC_FILES.map((d) => d.target),
      ...expectedRuntime,
    ]);
    const actualFiles = [];
    let unpackedBytes = 0;
    function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        assert.equal(entry.isSymbolicLink(), false, `Unexpected symlink: ${entry.name}`);
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          actualFiles.push(path.relative(pkgDir, full).split(path.sep).join('/'));
          unpackedBytes += fs.statSync(full).size;
        }
      }
    }
    walk(pkgDir);
    assert.deepEqual(actualFiles.sort(), [...expectedFiles].sort());

    // Verify real Node package-specifier resolution ("opencode-gemini-app" and "opencode-gemini-app/server")
    // from an isolated consumer directory with node_modules/opencode-gemini-app -> unpacked package.
    const consumerDir = path.join(tempRoot, 'consumer');
    const nmPkgDir = path.join(consumerDir, 'node_modules', 'opencode-gemini-app');
    fs.mkdirSync(path.dirname(nmPkgDir), { recursive: true });
    fs.cpSync(pkgDir, nmPkgDir, { recursive: true });
    fs.writeFileSync(path.join(consumerDir, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
    const resolverProbe = path.join(consumerDir, 'probe.mjs');
    fs.writeFileSync(
      resolverProbe,
      `export const v1 = await import('opencode-gemini-app');\nexport const v2 = await import('opencode-gemini-app/server');\n`,
    );
    const resolvedMods = await import(pathToFileURL(resolverProbe).href);

    // Dynamically import unpacked standalone tarball entry via package exports "." and verify V1 plugin hooks.
    const mod = resolvedMods.v1;
    assert.equal(typeof mod.default, 'function');
    assert.equal(mod.default, mod.GeminiAppOpenCodePlugin);
    // Legacy loaders enumerate Object.values(mod): ensure public "." exports only one unique function (no factory leak).
    const uniqueRootExports = [...new Set(Object.values(mod))];
    assert.equal(uniqueRootExports.length, 1);
    assert.equal(uniqueRootExports[0], mod.default);

    const hooks = await mod.default({});
    assert.equal(typeof hooks.config, 'function');
    assert.equal(hooks.auth?.provider, 'gemini-app');
    assert.equal(typeof hooks.auth?.loader, 'function');
    assert.equal(typeof hooks.auth?.usage, 'function');
    assert.match(hooks.auth?.icon, /^data:image\/png;base64,/);
    assert.equal(hooks.auth?.methods?.length, 2);
    assert.equal(hooks.provider?.id, 'gemini-app');

    const cfg = {};
    await hooks.config(cfg);
    assert.equal(cfg.provider['gemini-app'].npm, '@ai-sdk/openai-compatible');
    assert.equal(cfg.provider['gemini-app'].api, 'https://gemini-app.local/v1');
    assert.equal(cfg.provider['gemini-app'].options.baseURL, 'https://gemini-app.local/v1');
    assert.deepEqual(
      Object.keys(cfg.provider['gemini-app'].models),
      ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto'],
    );
    for (const id of ['gemini-neon', 'gemini-carbon', 'gemini-helium']) {
      assert.ok(Object.keys(cfg.provider['gemini-app'].models[id].variants || {}).length > 0);
    }
    // Models without a caller-facing thinking control expose no reasoning variants.
    for (const id of ['gemini-auto']) {
      assert.equal(cfg.provider['gemini-app'].models[id].variants, undefined);
    }
    const expectedInputs = ['text', 'image', 'audio', 'video', 'pdf'];
    for (const model of Object.values(cfg.provider['gemini-app'].models)) {
      assert.deepEqual(model.modalities.input, expectedInputs);
    }

    const loaderRes = await hooks.auth.loader(async () => ({
      type: 'oauth',
      refresh: 'synthetic-refresh',
      access: 'synthetic-access',
      expires: Date.now() + 600_000,
    }));
    assert.equal(loaderRes.baseURL, 'https://gemini-app.local/v1');
    assert.equal(typeof loaderRes.fetch, 'function');

    // Verify dual-compatible "./server" entrypoint ("opencode-gemini-app/server") across all 3 host contracts:
    // 1. OpenCode 1.x (v1.19.6+ readV1Plugin): resolves exports["./server"], requires default object with id + server() and no tui().
    // 2. Magpie host.js: resolves exports["./server"] first, picks default.server() without fallback.
    // 3. OpenCode V2: resolves exports["./server"], uses default.id + default.setup(ctx).
    const v2Mod = resolvedMods.v2;
    assert.equal(typeof v2Mod.default, 'object');
    assert.equal(v2Mod.default.id, 'opencode-gemini-app');
    assert.equal(typeof v2Mod.default.server, 'function');
    assert.equal(v2Mod.default.server, mod.default);
    assert.equal(v2Mod.default.tui, undefined);
    assert.equal(typeof v2Mod.default.setup, 'function');
    const serverV1Hooks = await v2Mod.default.server({});
    assert.equal(serverV1Hooks.auth?.provider, 'gemini-app');
    assert.equal(serverV1Hooks.provider?.id, 'gemini-app');

    const v2Providers = [];
    const v2Methods = [];
    const cleanupV2 = await v2Mod.default.setup({
      integration: {
        async transform(cb) {
          cb({
            update() {},
            method: {
              update(reg) { v2Methods.push(reg); },
            },
          });
          return { async dispose() {} };
        },
        connection: {
          async active() { return undefined; },
          async resolve() { return undefined; },
        },
      },
      provider: {
        async transform(cb) {
          cb({
            add(entry) {
              // Ensure Provider.Info & Model.Info survive OpenCode V2's structuredClone()
              v2Providers.push({
                info: structuredClone(entry.info),
                models: structuredClone(entry.models),
              });
            },
          });
          return { async dispose() {} };
        },
      },
      model: {
        async transform() { return { async dispose() {} }; },
        async reload() {},
      },
    });
    assert.equal(typeof cleanupV2, 'function');
    try {
      assert.equal(v2Methods.length, 1);
      assert.equal(v2Methods[0].integrationID, 'gemini-app');
      assert.equal(v2Methods[0].method.type, 'oauth');
      assert.equal(v2Providers.length, 1);
      assert.equal(v2Providers[0].info.id, 'gemini-app');
      assert.equal(v2Providers[0].info.integrationID, 'gemini-app');
      assert.equal(v2Providers[0].info.activation, 'auto');
      assert.equal(v2Providers[0].info.package, '@opencode/ai/providers/openai-compatible');
      assert.match(v2Providers[0].info.settings.baseURL, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
      assert.deepEqual(
        v2Providers[0].models.map((m) => m.id),
        ['gemini-neon', 'gemini-carbon', 'gemini-helium', 'gemini-auto'],
      );
      for (const m of v2Providers[0].models) {
        assert.equal(m.providerID, 'gemini-app');
        assert.equal(m.modelID, m.id);
        assert.equal(m.status, 'active');
        assert.equal(m.enabled, true);
        assert.equal(m.capabilities.tools, true);
        assert.deepEqual(m.capabilities.input, expectedInputs);
        assert.ok(Number.isInteger(m.limit.context) && m.limit.context > 0);
        assert.ok(Number.isInteger(m.limit.output) && m.limit.output > 0);
        if (m.id === 'gemini-auto') assert.deepEqual(m.variants, []);
        else assert.ok(Array.isArray(m.variants) && m.variants.length > 0);
      }
    } finally {
      await cleanupV2();
    }

    return {
      verified: true,
      package: pkg.name,
      version: pkg.version,
      unpackedFiles: actualFiles.length,
      unpackedBytes,
      runtimeSmoke: 'passed',
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await verifyOpenCodePackageStaging();
  console.log(JSON.stringify(result));
}
