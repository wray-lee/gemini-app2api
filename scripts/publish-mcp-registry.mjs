import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SERVER_JSON = 'extensions/mcp/server.json';

export async function getNpmPackageState(pkgName, version, { fetchImpl = globalThis.fetch } = {}) {
  const exactUrl = `https://registry.npmjs.org/${encodeURIComponent(pkgName)}/${encodeURIComponent(version)}`;
  const exactRes = await fetchImpl(exactUrl, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (exactRes.status === 200) return { available: true, latest: version };
  let latest = 'unknown';
  try {
    const latestRes = await fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}/latest`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (latestRes.status === 200) {
      const data = await latestRes.json();
      if (typeof data?.version === 'string') latest = data.version;
    }
  } catch {}
  return { available: false, latest };
}

export async function isMcpRegistryVersionActive(serverName, version, { fetchImpl = globalThis.fetch } = {}) {
  try {
    const url = `https://registry.modelcontextprotocol.io/v0.1/servers?search=${encodeURIComponent(serverName)}`;
    const res = await fetchImpl(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status !== 200) return false;
    const data = await res.json();
    return Array.isArray(data?.servers) && data.servers.some(
      (entry) => entry?.server?.name === serverName && entry?.server?.version === version,
    );
  } catch {
    return false;
  }
}

export async function runPublishMcpRegistry({
  rootDir = ROOT,
  serverJsonRel = DEFAULT_SERVER_JSON,
  fetchImpl = globalThis.fetch,
  execPublisher = (args) =>
    spawnSync('mcp-publisher', args, { cwd: rootDir, encoding: 'utf8' }),
  log = console.log,
} = {}) {
  const serverJsonPath = path.join(rootDir, serverJsonRel);
  const manifest = JSON.parse(fs.readFileSync(serverJsonPath, 'utf8'));
  const serverName = manifest?.name;
  const serverVersion = manifest?.version;
  const npmPkg = manifest?.packages?.[0]?.identifier;
  const npmVersion = manifest?.packages?.[0]?.version;
  if (!serverName || !serverVersion || !npmPkg || !npmVersion) {
    throw new Error(`Invalid MCP server manifest at ${serverJsonRel}`);
  }

  // 1. Skip immediately if already active on the Official MCP Registry (e.g. published by GitHub Actions OIDC).
  if (await isMcpRegistryVersionActive(serverName, serverVersion, { fetchImpl })) {
    log(`[skip] ${serverName}@${serverVersion} is already active on Official MCP Registry.`);
    return { skipped: true };
  }

  // 2. Fail fast BEFORE touching MCP Registry auth if the npm tarball isn't published yet.
  const npmState = await getNpmPackageState(npmPkg, npmVersion, { fetchImpl });
  if (!npmState.available) {
    throw new Error(
      `${npmPkg}@${npmVersion} is NOT published on npm yet (latest on npm: ${npmState.latest}).\n` +
        `Run "npm run publish:all" (or "npm run publish:mcp") first — once ${npmPkg}@${npmVersion} is on npm, GitHub Actions OIDC (.github/workflows/mcp-registry.yml) also publishes ${serverName}@${serverVersion} automatically without manual login.`,
    );
  }

  // 3. Validate locally, ensure npm CDN visibility, and publish using existing session ONLY (NEVER force interactive login here).
  const validated = execPublisher(['validate', serverJsonRel]);
  if (validated.status !== 0) {
    throw new Error(`mcp-publisher validate failed:\n${(validated.stderr || validated.stdout || '').trim()}`);
  }
  const waited = execPublisher(['wait-for-npm', '--timeout', '2m', serverJsonRel]);
  if (waited.status !== 0) {
    throw new Error(`mcp-publisher wait-for-npm failed:\n${(waited.stderr || waited.stdout || '').trim()}`);
  }

  const published = execPublisher(['publish', '--skip-existing', serverJsonRel]);
  if (published.stdout) process.stdout.write(published.stdout);
  if (published.stderr) process.stderr.write(published.stderr);
  if (published.status !== 0) {
    const combined = `${published.stdout || ''}\n${published.stderr || ''}`;
    if (/token expired|not logged in|must be logged in|authentication/i.test(combined)) {
      throw new Error(
        `Official MCP Registry token is missing or expired.\n` +
          `- Recommended (zero device-code login): let GitHub Actions OIDC (.github/workflows/mcp-registry.yml) publish automatically, or trigger "Publish Official MCP Registry" in GitHub Actions.\n` +
          `- Manual CLI fallback: run "npm run login:mcp:registry" once, then re-run "npm run publish:mcp:registry".`,
      );
    }
    throw new Error(`mcp-publisher publish exited with code ${published.status ?? 1}`);
  }

  return { skipped: false };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPublishMcpRegistry().catch((err) => {
    console.error(err?.message || err);
    process.exitCode = 1;
  });
}
