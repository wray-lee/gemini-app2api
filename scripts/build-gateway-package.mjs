import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  root,
  GATEWAY_ADMIN_ASSETS,
  sourceFiles,
  checkFiles,
  assertContainedRegularFile,
} from './release-files.mjs';
import { scanEcmaModule } from './js-module-scanner.mjs';
import {
  DEFAULT_FORBIDDEN_MODULES,
  assertSafePackageOutDir,
  assertCleanablePackageOutDir,
  cleanStagedBuildOutputs,
  stagePackageFiles,
  packStagedPackage,
  parsePackageBuilderArgs,
} from './lib/package-builder.mjs';

export { GATEWAY_ADMIN_ASSETS };

export const GATEWAY_ENTRY_FILES = Object.freeze([
  'bin/gemini-gateway',
  'src/gateway-server.mjs',
]);

export const GATEWAY_BUILD_MARKER = '.gateway-package-build-marker';
const MANAGED_BUILD_DIR = '.gateway-package-build';

export const GATEWAY_DOC_FILES = Object.freeze([
  { source: 'README.md', target: 'README.md' },
  { source: 'LICENSE', target: 'LICENSE' },
  { source: 'DISCLAIMER.md', target: 'DISCLAIMER.md' },
  { source: 'SECURITY.md', target: 'SECURITY.md' },
  { source: '.env.example', target: '.env.example' },
]);

const CHILD_PROCESS_ALLOWLIST = new Set(['src/gateway/state.mjs']);
const ALLOWED_RUNTIME_PREFIXES = ['bin/', 'src/', 'native-wire/'];
const REPO_RAW_BASE = 'https://raw.githubusercontent.com/ShawTim/gemini-app2api/main/';
const REPO_BLOB_BASE = 'https://github.com/ShawTim/gemini-app2api/blob/main/';

export function assertSafeGatewayOutDir(outDir, baseRoot = root) {
  return assertSafePackageOutDir(outDir, baseRoot);
}

export function traceGatewayRuntimeClosure({
  baseRoot = root,
  entries = GATEWAY_ENTRY_FILES,
} = {}) {
  const curated = new Set(sourceFiles(baseRoot));
  const visited = new Set();
  const queue = [...entries];

  while (queue.length > 0) {
    const relPosix = queue.shift();
    if (visited.has(relPosix)) continue;
    if (!ALLOWED_RUNTIME_PREFIXES.some((prefix) => relPosix.startsWith(prefix))) {
      throw new Error(`Unapproved Gateway runtime path: ${relPosix}`);
    }
    if (!curated.has(relPosix)) {
      throw new Error(`Gateway runtime file outside curated release manifest: ${relPosix}`);
    }
    assertContainedRegularFile(baseRoot, relPosix, 'Unsafe file in Gateway package');
    const absPath = path.join(baseRoot, ...relPosix.split('/'));
    const source = fs.readFileSync(absPath, 'utf8');
    visited.add(relPosix);

    const { staticSpecifiers, dynamicSpecifiers } = scanEcmaModule(
      source,
      relPosix,
      { allowChildProcess: CHILD_PROCESS_ALLOWLIST.has(relPosix) },
    );

    for (const spec of [...staticSpecifiers, ...dynamicSpecifiers]) {
      if (spec === 'node:child_process' || spec === 'child_process') {
        if (!CHILD_PROCESS_ALLOWLIST.has(relPosix)) {
          throw new Error(`Unexpected child_process import in Gateway runtime: ${relPosix}`);
        }
        continue;
      }
      if (DEFAULT_FORBIDDEN_MODULES.has(spec)) {
        throw new Error(`Forbidden runtime module "${spec}" imported by ${relPosix}`);
      }
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('.')) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(relPosix), spec));
        if (target.startsWith('..')) {
          throw new Error(`Relative import escapes repository root: ${relPosix} -> ${spec}`);
        }
        queue.push(target);
        continue;
      }
      throw new Error(`Unexpected bare runtime dependency "${spec}" imported by ${relPosix}`);
    }
  }

  for (const asset of GATEWAY_ADMIN_ASSETS) {
    if (!curated.has(asset)) {
      throw new Error(`Admin V2 asset outside curated release manifest: ${asset}`);
    }
    assertContainedRegularFile(baseRoot, asset, 'Unsafe Admin V2 asset in Gateway package');
    visited.add(asset);
  }

  return [...visited].sort();
}

export function rewriteGatewayNpmReadme(markdown) {
  return String(markdown)
    // Rewrite relative image paths so npmjs.com renders GitHub-hosted visuals cleanly.
    .replace(
      /(src=["']|!\[[^\]]*\]\()((?:docs\/assets|extensions\/antigravity\/assets)\/[^"')\s]+)/g,
      (_, prefix, relPath) => `${prefix}${REPO_RAW_BASE}${relPath}`,
    )
    // Rewrite relative markdown doc links (including nested badge links like [![License: MIT](...)](LICENSE))
    // to GitHub blob URLs while preserving external URLs and in-page anchors.
    .replace(
      /(\[(?:!\[[^\]]*\]\([^)]+\)|[^\]])+\]\()((?:docs|extensions|examples)\/[^)\s]+|(?:README\.zh(?:-CN)?\.md|LICENSE|DISCLAIMER\.md|SECURITY\.md|CONTRIBUTING\.md|CHANGELOG\.md))(\))/g,
      (_, open, relPath, close) => `${open}${REPO_BLOB_BASE}${relPath}${close}`,
    );
}

export function buildGatewayPackage({
  baseRoot = root,
  outDir = path.join(baseRoot, MANAGED_BUILD_DIR, 'package'),
  packDir,
  clean = false,
  pack = false,
} = {}) {
  const resolvedOut = assertSafeGatewayOutDir(outDir, baseRoot);
  const defaultPackDir = path.dirname(resolvedOut);
  const resolvedPackDir = packDir
    ? assertSafeGatewayOutDir(packDir, baseRoot)
    : pack
      ? assertSafeGatewayOutDir(defaultPackDir, baseRoot)
      : defaultPackDir;

  const existingOutStat = fs.lstatSync(resolvedOut, { throwIfNoEntry: false });
  if (existingOutStat && !clean) {
    if (!existingOutStat.isDirectory()) {
      throw new Error(`Output path exists and is not a directory: ${resolvedOut}`);
    }
    if (fs.readdirSync(resolvedOut).length > 0) {
      throw new Error(`Output directory is not empty (pass --clean to rebuild): ${resolvedOut}`);
    }
  }
  if (clean) {
    if (pack && resolvedPackDir === resolvedOut) {
      throw new Error('Pack directory must be separate from package output directory');
    }
    assertCleanablePackageOutDir(resolvedOut, baseRoot, {
      marker: GATEWAY_BUILD_MARKER,
      managedDirName: MANAGED_BUILD_DIR,
    });
  }

  assertContainedRegularFile(baseRoot, 'package.json', 'Unsafe file in Gateway package');
  const rootPkg = JSON.parse(fs.readFileSync(path.join(baseRoot, 'package.json'), 'utf8'));
  if (!rootPkg?.name || rootPkg.name !== 'gemini-app2api') {
    throw new Error('Root package.json must have name "gemini-app2api"');
  }
  if (!rootPkg?.version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(rootPkg.version)) {
    throw new Error('Root package.json must specify a valid SemVer version');
  }

  const runtimeFiles = traceGatewayRuntimeClosure({ baseRoot });
  for (const doc of GATEWAY_DOC_FILES) {
    assertContainedRegularFile(baseRoot, doc.source, 'Unsafe doc file in Gateway package');
  }

  checkFiles([...runtimeFiles, ...GATEWAY_DOC_FILES.map((d) => d.source)], baseRoot);

  if (clean) {
    cleanStagedBuildOutputs({
      resolvedOut,
      existingOutStat,
      packDir,
      resolvedPackDir,
      defaultPackDir,
      assertSafeOutDir: assertSafeGatewayOutDir,
      baseRoot,
      managedDirName: MANAGED_BUILD_DIR,
      packageName: rootPkg.name,
    });
  }

  const { runtimeBytes, publishedFiles } = stagePackageFiles({
    baseRoot,
    resolvedOut,
    markerFile: GATEWAY_BUILD_MARKER,
    markerContent: JSON.stringify({ generatedBy: 'scripts/build-gateway-package.mjs', package: rootPkg.name }) + '\n',
    runtimeFiles,
    docFiles: GATEWAY_DOC_FILES,
    executableFiles: ['bin/gemini-gateway'],
  });

  // Rewrite staged README.md relative asset/doc links to absolute GitHub URLs for npmjs.com.
  const stagedReadmePath = path.join(resolvedOut, 'README.md');
  const rawReadme = fs.readFileSync(stagedReadmePath, 'utf8');
  fs.writeFileSync(stagedReadmePath, rewriteGatewayNpmReadme(rawReadme), { mode: 0o644 });

  const manifest = {
    name: rootPkg.name,
    version: rootPkg.version,
    description: rootPkg.description,
    type: 'module',
    bin: {
      'gemini-app2api': './bin/gemini-gateway',
      'gemini-gateway': './bin/gemini-gateway',
    },
    main: './src/gateway/app.mjs',
    license: rootPkg.license || 'MIT',
    author: 'shawtim',
    homepage: 'https://github.com/ShawTim/gemini-app2api',
    repository: rootPkg.repository,
    bugs: {
      url: 'https://github.com/ShawTim/gemini-app2api/issues',
    },
    keywords: [
      'gemini',
      'gemini-app',
      'gemini-neon',
      'gemini-carbon',
      'gemini-helium',
      'openai-compatible',
      'llm-gateway',
      'mcp',
      'http2',
      'nano-banana',
      'lyria',
      'veo',
      'coding-agent',
    ],
    engines: rootPkg.engines || { node: '>=22.0.0' },
    files: publishedFiles,
    dependencies: {},
  };

  fs.writeFileSync(
    path.join(resolvedOut, 'package.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    { flag: 'wx', mode: 0o644 },
  );

  const tarball = pack ? packStagedPackage({ resolvedOut, resolvedPackDir }) : null;

  return {
    built: true,
    outDir: resolvedOut,
    name: manifest.name,
    version: manifest.version,
    files: publishedFiles.length + 1,
    runtimeFiles: runtimeFiles.length,
    runtimeBytes,
    tarball,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parsePackageBuilderArgs(process.argv.slice(2));
  const result = buildGatewayPackage(opts);
  console.log(JSON.stringify(result));
}
