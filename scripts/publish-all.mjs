import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const NPM_PUBLISH_TARGETS = Object.freeze([
  { label: 'gateway', manifest: 'package.json', script: 'publish:gateway' },
  { label: 'pi', manifest: 'extensions/pi/package-meta.json', script: 'publish:pi' },
  { label: 'openclaw', manifest: 'extensions/openclaw/package-meta.json', script: 'publish:openclaw:npm' },
  { label: 'mcp', manifest: 'extensions/mcp/package-meta.json', script: 'publish:mcp' },
  { label: 'opencode', manifest: 'extensions/opencode/package.json', script: 'publish:opencode' },
  { label: 'cli', manifest: 'extensions/cli/package-meta.json', script: 'publish:cli' },
]);

export function readTargetPackageInfo(rootDir = ROOT, target) {
  const raw = JSON.parse(fs.readFileSync(path.join(rootDir, target.manifest), 'utf8'));
  if (typeof raw?.name !== 'string' || !raw.name || typeof raw?.version !== 'string' || !raw.version) {
    throw new Error(`Invalid package manifest: ${target.manifest}`);
  }
  return { ...target, name: raw.name, version: raw.version };
}

export async function isNpmVersionPublished(name, version, { fetchImpl = globalThis.fetch } = {}) {
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  const res = await fetchImpl(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 200) return true;
  if (res.status === 404) return false;
  throw new Error(`Unexpected npm registry status ${res.status} while checking ${name}@${version}`);
}

export async function runPublishAll({
  rootDir = ROOT,
  args = process.argv.slice(2),
  fetchImpl = globalThis.fetch,
  runScript = (script) => {
    const cmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const r = spawnSync(cmd, ['run', script], { cwd: rootDir, stdio: 'inherit' });
    return r.status ?? 1;
  },
  log = console.log,
  warn = console.warn,
} = {}) {
  const dryRun = args.includes('--dry-run');
  const npmOnly = args.includes('--npm-only');
  const extensionsOnly = args.includes('--extensions-only');
  const targets = (extensionsOnly
    ? NPM_PUBLISH_TARGETS.filter((t) => t.label !== 'gateway')
    : NPM_PUBLISH_TARGETS
  ).map((t) => readTargetPackageInfo(rootDir, t));

  const pending = [];
  for (const pkg of targets) {
    const published = await isNpmVersionPublished(pkg.name, pkg.version, { fetchImpl });
    if (published) {
      log(`[skip] ${pkg.name}@${pkg.version} is already live on npm.`);
    } else {
      pending.push(pkg);
      if (dryRun) {
        log(`[pending] ${pkg.name}@${pkg.version} (${pkg.script})`);
      }
    }
  }

  if (dryRun) {
    log(`Summary: ${targets.length - pending.length}/${targets.length} live on npm, ${pending.length} pending.`);
    return { publishedCount: 0, skippedCount: targets.length - pending.length, pendingCount: pending.length };
  }

  let publishedCount = 0;
  for (const pkg of pending) {
    log(`\n==> Publishing ${pkg.name}@${pkg.version} via npm run ${pkg.script}...`);
    const code = runScript(pkg.script);
    if (code !== 0) {
      throw new Error(
        `Failed publishing ${pkg.name}@${pkg.version} (exit ${code}). Re-run "npm run publish:all" to resume; already-published packages are skipped automatically.`,
      );
    }
    publishedCount++;
  }

  log(`\nAll ${targets.length} npm packages are live (${publishedCount} newly published, ${targets.length - pending.length} already live).`);

  if (!npmOnly) {
    const openclaw = targets.find((t) => t.label === 'openclaw');
    log(`\n==> Syncing ${openclaw?.name ?? 'openclaw-gemini-app'}@${openclaw?.version ?? ''} to ClawHub...`);
    const clawCode = runScript('publish:openclaw:clawhub');
    if (clawCode !== 0) {
      warn(
        `[warn] ClawHub publish exited with code ${clawCode} (all npm packages are already live). To retry ClawHub alone: npm run publish:openclaw:clawhub`,
      );
    }
  }

  return { publishedCount, skippedCount: targets.length - pending.length, pendingCount: 0 };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPublishAll().catch((err) => {
    console.error(err?.message || err);
    process.exitCode = 1;
  });
}
