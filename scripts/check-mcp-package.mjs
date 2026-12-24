import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildMcpPackage,
  traceMcpRuntimeClosure,
  MCP_BUILD_MARKER,
  MCP_DOC_FILES,
} from './build-mcp-package.mjs';

export async function verifyMcpPackageStaging({ baseRoot } = {}) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gemini-app-check-'));
  try {
    const outDir = path.join(tempRoot, 'package');
    const packDir = path.join(tempRoot, 'pack');
    const built = buildMcpPackage({ baseRoot, outDir, packDir, clean: true, pack: true });
    assert.equal(built.built, true);
    assert.ok(built.tarball && fs.existsSync(built.tarball));

    const unpackDir = path.join(tempRoot, 'unpacked');
    fs.mkdirSync(unpackDir, { recursive: true });
    execFileSync('tar', ['-xzf', built.tarball, '-C', unpackDir], { stdio: 'ignore' });
    const pkgDir = path.join(unpackDir, 'package');

    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    assert.equal(pkg.name, 'mcp-gemini-app');
    assert.equal(pkg.mcpName, 'io.github.ShawTim/mcp-gemini-app');
    assert.equal(pkg.type, 'module');

    // Enforce single-source-of-truth invariants against Official MCP Registry manifest.
    const repoRoot = baseRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const serverManifestPath = path.join(repoRoot, 'extensions', 'mcp', 'server.json');
    const serverManifest = JSON.parse(fs.readFileSync(serverManifestPath, 'utf8'));
    assert.equal(serverManifest.name, pkg.mcpName, 'server.json name must match package.json mcpName');
    assert.equal(serverManifest.version, pkg.version, 'server.json version must match package.json version');
    assert.equal(serverManifest.packages?.[0]?.identifier, pkg.name, 'server.json packages[0].identifier must match package.json name');
    assert.equal(serverManifest.packages?.[0]?.version, pkg.version, 'server.json packages[0].version must match package.json version');
    assert.equal(typeof serverManifest.description, 'string');
    assert.ok(serverManifest.description.length > 0 && serverManifest.description.length <= 100, `server.json description must be 1..100 chars (got ${serverManifest.description.length})`);
    assert.deepEqual(pkg.dependencies, {});
    assert.equal(pkg.bin?.['mcp-gemini-app'], './extensions/mcp/cli.js');
    assert.equal(fs.existsSync(path.join(pkgDir, MCP_BUILD_MARKER)), false, 'build marker must not leak into tarball');

    const expectedRuntime = traceMcpRuntimeClosure({ baseRoot });
    const expectedFiles = new Set([
      'package.json',
      ...MCP_DOC_FILES.map((d) => d.target),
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

    // Spawn the unpacked standalone CLI over stdio and verify initialize, ping, tools/list, and MCP App resources offline.
    const cliPath = path.join(pkgDir, 'extensions/mcp/cli.js');
    const rpcInput = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'smoke', version: '1' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'ui://gemini-app/account.html' } }),
    ].join('\n') + '\n';

    const smoke = spawnSync(process.execPath, [cliPath], {
      cwd: pkgDir,
      input: rpcInput,
      encoding: 'utf8',
      timeout: 10_000,
      env: { PATH: process.env.PATH, HOME: tempRoot },
    });
    assert.equal(smoke.status, 0, `Unpacked MCP CLI stdio smoke failed: ${smoke.stderr}`);
    const responses = smoke.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(responses.length, 5);
    assert.equal(responses[0].id, 1);
    assert.equal(responses[0].result.protocolVersion, '2025-03-26');
    assert.equal(responses[0].result.serverInfo.name, 'mcp-gemini-app');
    assert.equal(responses[0].result.serverInfo.version, pkg.version);
    assert.deepEqual(responses[0].result.capabilities, { tools: { listChanged: true }, resources: {} });
    assert.equal(responses[1].id, 2);
    assert.deepEqual(responses[1].result, {});
    assert.equal(responses[2].id, 3);
    // Plain MCP client (without io.modelcontextprotocol/ui capability) must NOT see app-only UI action tools.
    assert.deepEqual(
      responses[2].result.tools.map((t) => t.name),
      ['ask_gemini', 'gemini_search', 'gemini_generate_image', 'gemini_generate_music', 'gemini_generate_video', 'gemini_quota', 'gemini_account'],
    );
    assert.equal(responses[3].id, 4);
    assert.equal(responses[3].result.resources[0]?.uri, 'ui://gemini-app/account.html');
    assert.equal(responses[3].result.resources[0]?.mimeType, 'text/html;profile=mcp-app');
    assert.equal(responses[4].id, 5);
    assert.equal(responses[4].result.contents[0]?.mimeType, 'text/html;profile=mcp-app');
    assert.match(responses[4].result.contents[0]?.text || '', /ui\/initialize/);

    return {
      verified: true,
      package: pkg.name,
      version: pkg.version,
      unpackedFiles: actualFiles.length,
      unpackedBytes,
      stdioSmoke: 'passed',
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await verifyMcpPackageStaging();
  console.log(JSON.stringify(result));
}
