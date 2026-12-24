import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildGatewayPackage,
  traceGatewayRuntimeClosure,
  GATEWAY_BUILD_MARKER,
  GATEWAY_DOC_FILES,
} from './build-gateway-package.mjs';

function spawnUnpackedCli(cliPath, args, options) {
  // On POSIX, execute the bin directly to verify executable bit + #!/usr/bin/env node shebang.
  if (process.platform !== 'win32') {
    return spawn(cliPath, args, options);
  }
  return spawn(process.execPath, [cliPath, ...args], options);
}

function runUnpackedGatewayBootSmoke(cliPath, { workDir, dataDir, homeDir }) {
  return new Promise((resolve, reject) => {
    const child = spawnUnpackedCli(cliPath, [], {
      cwd: workDir,
      env: {
        PATH: process.env.PATH,
        HOME: homeDir,
        USERPROFILE: homeDir,
        GATEWAY_DATA_DIR: dataDir,
        GATEWAY_HOST: '127.0.0.1',
        PORT: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let verificationStarted = false;
    let verificationPassed = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`Unpacked gateway boot smoke timed out.\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 10_000);

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGKILL'); } catch {}
      reject(err);
    };

    child.once('error', fail);
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.stdout.on('data', async (chunk) => {
      stdout += chunk.toString('utf8');
      if (verificationStarted) return;
      for (const line of stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        let parsed;
        try { parsed = JSON.parse(trimmed); } catch { continue; }
        if (parsed?.event === 'gateway.started' && typeof parsed.origin === 'string') {
          verificationStarted = true;
          try {
            const [healthRes, adminRes, adminJsRes] = await Promise.all([
              fetch(`${parsed.origin}/health`),
              fetch(`${parsed.origin}/admin/`),
              fetch(`${parsed.origin}/admin/app.js`),
            ]);
            assert.equal(healthRes.status, 200, `Expected /health 200, got ${healthRes.status}`);
            assert.equal(adminRes.status, 200, `Expected /admin/ 200, got ${adminRes.status}`);
            assert.equal(adminJsRes.status, 200, `Expected /admin/app.js 200, got ${adminJsRes.status}`);
            const html = await adminRes.text();
            assert.match(html, /Gemini App2API/);
            verificationPassed = true;
            child.kill('SIGTERM');
          } catch (err) {
            fail(err);
          }
          return;
        }
      }
    });

    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!verificationPassed) {
        reject(new Error(`Unpacked gateway exited before HTTP verification completed (code=${code}, signal=${signal}).\nstdout: ${stdout}\nstderr: ${stderr}`));
        return;
      }
      const cleanExit =
        process.platform === 'win32'
          ? code === 0 || signal === 'SIGTERM' || code === null
          : code === 0;
      if (!cleanExit) {
        reject(new Error(`Unpacked gateway did not shut down cleanly on SIGTERM (code=${code}, signal=${signal}).\nstderr: ${stderr}`));
        return;
      }
      resolve({ verificationPassed: true });
    });
  });
}

export async function verifyGatewayPackageStaging({ baseRoot } = {}) {
  const tempRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gemini-app2api-pkg-check-'));
  try {
    const outDir = path.join(tempRoot, 'package');
    const packDir = path.join(tempRoot, 'pack');
    const built = buildGatewayPackage({ baseRoot, outDir, packDir, clean: true, pack: true });
    assert.equal(built.built, true);
    assert.ok(built.tarball && fs.existsSync(built.tarball));

    const unpackDir = path.join(tempRoot, 'unpacked');
    fs.mkdirSync(unpackDir, { recursive: true });
    execFileSync('tar', ['-xzf', built.tarball, '-C', unpackDir], { stdio: 'ignore' });
    const pkgDir = path.join(unpackDir, 'package');

    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    assert.equal(pkg.name, 'gemini-app2api');
    assert.equal(pkg.private, undefined, 'staged gateway package must not be private');
    assert.equal(pkg.type, 'module');
    assert.deepEqual(pkg.dependencies, {});
    assert.equal(pkg.bin?.['gemini-app2api'], './bin/gemini-gateway');
    assert.equal(pkg.bin?.['gemini-gateway'], './bin/gemini-gateway');
    assert.equal(fs.existsSync(path.join(pkgDir, GATEWAY_BUILD_MARKER)), false, 'build marker must not leak into tarball');

    // Verify staged README rewrote relative assets & nested badge links to absolute GitHub URLs.
    const stagedReadme = fs.readFileSync(path.join(pkgDir, 'README.md'), 'utf8');
    assert.match(stagedReadme, /https:\/\/raw\.githubusercontent\.com\/ShawTim\/gemini-app2api\/main\/docs\/assets\/admin-v2-demo-dark-desktop\.png/);
    assert.match(stagedReadme, /https:\/\/github\.com\/ShawTim\/gemini-app2api\/blob\/main\/LICENSE/);
    assert.doesNotMatch(stagedReadme, /\]\(LICENSE\)/);

    const expectedRuntime = traceGatewayRuntimeClosure({ baseRoot });
    const expectedFiles = new Set([
      'package.json',
      ...GATEWAY_DOC_FILES.map((d) => d.target),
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

    const cliPath = path.join(pkgDir, 'bin/gemini-gateway');
    if (process.platform !== 'win32') {
      assert.ok((fs.statSync(cliPath).mode & 0o111) !== 0, 'unpacked bin/gemini-gateway must preserve executable bit');
    }

    const workDir = path.join(tempRoot, 'untrusted-project-cwd');
    const homeDir = path.join(tempRoot, 'home');
    const dataDir = path.join(tempRoot, 'data');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    // Place an untrusted 0644 project .env in CWD: `npx -y gemini-app2api` must ignore it
    // instead of failing with UNSAFE_ENV_FILE or inheriting untrusted project overrides.
    fs.writeFileSync(
      path.join(workDir, '.env'),
      'GATEWAY_HOST=0.0.0.0\nGATEWAY_DATA_DIR=/nonexistent/evil\n',
      { mode: 0o644 },
    );

    const helpCmd = process.platform !== 'win32' ? cliPath : process.execPath;
    const helpArgs = process.platform !== 'win32' ? ['--help'] : [cliPath, '--help'];
    const helpSmoke = spawnSync(helpCmd, helpArgs, {
      cwd: workDir,
      encoding: 'utf8',
      timeout: 5_000,
      env: { PATH: process.env.PATH, HOME: homeDir, USERPROFILE: homeDir },
    });
    assert.equal(helpSmoke.status, 0, `--help failed: ${helpSmoke.stderr}`);
    assert.match(helpSmoke.stdout, /gemini-app2api \[start\]/);

    const verArgs = process.platform !== 'win32' ? ['--version'] : [cliPath, '--version'];
    const verSmoke = spawnSync(helpCmd, verArgs, {
      cwd: workDir,
      encoding: 'utf8',
      timeout: 5_000,
      env: { PATH: process.env.PATH, HOME: homeDir, USERPROFILE: homeDir },
    });
    assert.equal(verSmoke.status, 0, `--version failed: ${verSmoke.stderr}`);
    assert.equal(verSmoke.stdout.trim(), `gemini-app2api ${pkg.version}`);

    // Zero-arg `npx -y gemini-app2api` boot from untrusted CWD + /health + /admin/ + clean SIGTERM smoke.
    await runUnpackedGatewayBootSmoke(cliPath, { workDir, dataDir, homeDir });

    return {
      verified: true,
      package: pkg.name,
      version: pkg.version,
      unpackedFiles: actualFiles.length,
      unpackedBytes,
      cliSmoke: 'passed',
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await verifyGatewayPackageStaging();
  console.log(JSON.stringify(result));
}
