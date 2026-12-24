#!/usr/bin/env node
// Parallel stage runner for release package checks (`--release`) and pre-release suites (`--prerelease`).
// Zero external dependencies; runs independent isolated verification stages concurrently and prints per-stage timings.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function runStage(stage) {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    const child = spawn(stage.cmd, stage.args, {
      cwd: root,
      env: { ...process.env, ...(stage.env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.once('error', (err) => {
      resolve({ name: stage.name, passed: false, code: null, durationMs: Date.now() - started, stdout, stderr: stderr + '\n' + err.message });
    });
    child.once('close', (code) => {
      const durationMs = Date.now() - started;
      const passed = code === 0;
      const tag = passed ? 'PASS' : 'FAIL';
      console.log(`${tag} ${stage.name} (${(durationMs / 1000).toFixed(1)}s)`);
      if (stage.printSummaryLine && passed) {
        const lastLine = stdout.trim().split('\n').filter(Boolean).at(-1);
        if (lastLine) console.log(`  ${lastLine}`);
      }
      resolve({ name: stage.name, passed, code, durationMs, stdout, stderr });
    });
  });
}

async function runStagesParallel(stages) {
  const t0 = Date.now();
  const results = await Promise.all(stages.map(runStage));
  const failed = results.filter((r) => !r.passed);
  for (const item of failed) {
    console.error(`\n--- FAIL: ${item.name} (exit=${item.code}) ---`);
    if (item.stdout.trim()) console.error(item.stdout.trim().slice(-4000));
    if (item.stderr.trim()) console.error(item.stderr.trim().slice(-4000));
  }
  const totalSec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(JSON.stringify({
    passed: failed.length === 0,
    stagesPassed: results.length - failed.length,
    stagesTotal: results.length,
    wallTimeSeconds: Number(totalSec),
  }));
  if (failed.length > 0) process.exitCode = 1;
}

const args = new Set(process.argv.slice(2));
const modeRelease = args.has('--release');
const modePrerelease = args.has('--prerelease');
const skipDocker = args.has('--no-docker');

if (!modeRelease && !modePrerelease) {
  console.error('Usage: node scripts/run-parallel.mjs --release | --prerelease [--no-docker]');
  process.exit(2);
}

if (modeRelease) {
  await runStagesParallel([
    { name: 'check-release', cmd: process.execPath, args: ['scripts/check-release.mjs'], printSummaryLine: true },
    { name: 'check-gateway-package', cmd: process.execPath, args: ['scripts/check-gateway-package.mjs'], printSummaryLine: true },
    { name: 'check-pi-package', cmd: process.execPath, args: ['scripts/check-pi-package.mjs'], printSummaryLine: true },
    { name: 'check-openclaw-package', cmd: process.execPath, args: ['scripts/check-openclaw-package.mjs'], printSummaryLine: true },
    { name: 'check-mcp-package', cmd: process.execPath, args: ['scripts/check-mcp-package.mjs'], printSummaryLine: true },
    { name: 'check-opencode-package', cmd: process.execPath, args: ['scripts/check-opencode-package.mjs'], printSummaryLine: true },
    { name: 'check-cli-package', cmd: process.execPath, args: ['scripts/check-cli-package.mjs'], printSummaryLine: true },
  ]);
} else {
  // Share CPU cores smoothly across concurrent browser + product + release stages to avoid oversubscription.
  const cpus = (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length) || 4;
  const pwWorkers = process.env.PW_WORKERS || String(Math.max(2, Math.min(6, Math.ceil(cpus / 2))));
  const productConcurrency = process.env.OFFLINE_TEST_CONCURRENCY || String(Math.max(4, Math.min(8, cpus)));

  const scratchDir = process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir());
  const stages = [
    { name: 'verify-offline-product-runner', cmd: process.execPath, args: ['scripts/verify-offline-product-runner.mjs'] },
    {
      name: 'historical-entry-gate',
      cmd: process.execPath,
      args: ['--import', './scripts/offline-contract-network-guard.mjs', 'test/historical-entry-gate-offline.mjs'],
      env: { PI_SCRATCH_DIR: scratchDir },
    },
    {
      name: 'docker-copy-closure',
      cmd: process.execPath,
      args: ['--import', './scripts/offline-contract-network-guard.mjs', 'test/docker-copy-closure-offline.mjs'],
      env: { PI_SCRATCH_DIR: scratchDir },
    },
    { name: 'test:current-contract', cmd: process.execPath, args: ['scripts/run-current-contract.mjs', '--run'], printSummaryLine: true },
    {
      name: 'test:product',
      cmd: process.execPath,
      args: ['scripts/run-offline-product.mjs', '--run'],
      env: { OFFLINE_TEST_CONCURRENCY: productConcurrency },
      printSummaryLine: true,
    },
    {
      name: 'test:browser',
      cmd: npmBin,
      args: ['run', 'test:browser'],
      env: { PW_WORKERS: pwWorkers },
      printSummaryLine: true,
    },
    { name: 'test:python', cmd: process.execPath, args: ['scripts/sdk-smoke.mjs'], printSummaryLine: true },
    { name: 'test:release', cmd: process.execPath, args: ['scripts/run-parallel.mjs', '--release'], printSummaryLine: true },
  ];

  if (!skipDocker) {
    stages.push({
      name: 'docker-build+smoke',
      cmd: 'sh',
      args: ['-c', 'docker build -t gemini-app2api-smoke . && node scripts/docker-smoke.mjs'],
      printSummaryLine: true,
    });
  }

  await runStagesParallel(stages);
}
