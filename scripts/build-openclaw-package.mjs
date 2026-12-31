import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  root,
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

export const OPENCLAW_ENTRY_FILE = 'extensions/openclaw/index.js';
export const OPENCLAW_MANIFEST_FILE = 'extensions/openclaw/openclaw.plugin.json';
export const OPENCLAW_BUILD_MARKER = '.openclaw-package-build-marker';

export const ALLOWED_OPENCLAW_RUNTIME_FILES = Object.freeze([
  'extensions/openclaw/index.js',
  'extensions/openclaw/models.js',
  'extensions/openclaw/auth.js',
  'extensions/openclaw/usage.js',
  'extensions/openclaw/stream.js',
  'extensions/pi/provider.js',
  'extensions/pi/auth.js',
  'extensions/pi/transcript.js',
  'extensions/pi/stream.js',
  'extensions/pi/stream-support.js',
  'extensions/pi/stream-credentials.js',
  'extensions/pi/stream-blocks.js',
  'native-wire/consumer-tool-codec.mjs',
  'native-wire/oauth-loopback.mjs',
  'native-wire/protobuf.mjs',
  'native-wire/robin-current.mjs',
  'src/native-provider.mjs',
  'src/openai-contract.mjs',
  'src/openai-response-writers.mjs',
  'src/openai-usage.mjs',
  'src/prompt-tool-schema.mjs',
  'src/responses-tool-namespaces.mjs',
  'src/tool-protocol.mjs',
  'src/image-input.mjs',
  'src/image-url.mjs',
  'src/gateway/oauth-client-defaults.mjs',
  'src/gateway/oauth-identity.mjs',
  'src/gateway/automatic-recovery.mjs',
  'src/gateway/continuation-cache.mjs',
  'src/gateway/continuation-prompt.mjs',
  'src/gateway/continuation-turn.mjs',
  'src/gateway/conversation-auto-cleanup.mjs',
  'src/gateway/image-download.mjs',
  'src/gateway/image-upload.mjs',
  'src/gateway/native-conversation-cleanup.mjs',
  'src/gateway/native-diagnostic.mjs',
  'src/gateway/native-evidence.mjs',
  'src/gateway/native-tool-guidance.mjs',
  'src/gateway/native-frame.mjs',
  'src/gateway/native-idle.mjs',
  'src/gateway/native-response-limits.mjs',
  'src/gateway/native-stream-buffer.mjs',
  'src/gateway/native-transport.mjs',
  'src/gateway/native-unary.mjs',
  'src/gateway/update-check.mjs',
  'src/gateway/outbound-proxy.mjs',
  'src/gateway/output-recovery.mjs',
  'src/gateway/quota-failover.mjs',
  'src/gateway/quota-transport.mjs',
  'src/gateway/quota.mjs',
  'src/gateway/soft-error.mjs',
  'src/gateway/structured-output.mjs',
  'src/gateway/subscription-transport.mjs',
  'src/gateway/subscription.mjs',
  'src/gateway/terms.mjs',
]);

export const OPENCLAW_DOC_FILES = Object.freeze([
  { source: 'extensions/openclaw/openclaw.plugin.json', target: 'openclaw.plugin.json' },
  { source: 'extensions/openclaw/README.md', target: 'README.md' },
  { source: 'LICENSE', target: 'LICENSE' },
  { source: 'DISCLAIMER.md', target: 'DISCLAIMER.md' },
]);

const MANAGED_BUILD_DIR = '.openclaw-package-build';

export function assertSafeOpenClawOutDir(outDir, baseRoot = root) {
  return assertSafePackageOutDir(outDir, baseRoot);
}

export function traceOpenClawRuntimeClosure({
  baseRoot = root,
  entry = OPENCLAW_ENTRY_FILE,
  allowedRuntimeFiles = ALLOWED_OPENCLAW_RUNTIME_FILES,
} = {}) {
  const allowedSet = new Set(allowedRuntimeFiles);
  const visited = new Set();

  function visit(relPosix) {
    const normalized = path.posix.normalize(relPosix);
    if (visited.has(normalized)) return;
    if (!allowedSet.has(normalized)) {
      throw new Error(`Unapproved file pulled into OpenClaw package runtime closure: ${normalized}`);
    }
    assertContainedRegularFile(baseRoot, normalized, 'Unsafe file in OpenClaw package');
    const absPath = path.join(baseRoot, ...normalized.split('/'));
    const source = fs.readFileSync(absPath, 'utf8');
    visited.add(normalized);

    const { staticSpecifiers, dynamicSpecifiers } = scanEcmaModule(source, normalized);
    for (const spec of [...staticSpecifiers, ...dynamicSpecifiers]) {
      if (DEFAULT_FORBIDDEN_MODULES.has(spec)) {
        throw new Error(`Forbidden runtime module "${spec}" imported by ${normalized}`);
      }
      if (spec.startsWith('node:')) {
        continue;
      }
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(normalized), spec));
        if (target.startsWith('..') || path.posix.isAbsolute(target)) {
          throw new Error(`Relative import escapes repository root in ${normalized}: ${spec}`);
        }
        visit(target);
        continue;
      }
      throw new Error(`External package import "${spec}" prohibited in zero-dependency OpenClaw package (${normalized})`);
    }
  }

  visit(entry);

  for (const expected of allowedSet) {
    if (!visited.has(expected)) {
      throw new Error(`Unused file listed in ALLOWED_OPENCLAW_RUNTIME_FILES: ${expected}`);
    }
  }

  return [...visited].sort();
}

export function buildOpenClawPackage({
  baseRoot = root,
  outDir = path.join(root, '.openclaw-package-build', 'package'),
  packDir = null,
  clean = false,
  pack = false,
  allowedRuntimeFiles = ALLOWED_OPENCLAW_RUNTIME_FILES,
} = {}) {
  const resolvedOut = assertSafeOpenClawOutDir(outDir, baseRoot);
  const defaultPackDir = path.dirname(resolvedOut);
  const resolvedPackDir = pack
    ? assertSafeOpenClawOutDir(packDir || defaultPackDir, baseRoot)
    : packDir
      ? assertSafeOpenClawOutDir(packDir, baseRoot)
      : null;

  const existingOutStat = fs.lstatSync(resolvedOut, { throwIfNoEntry: false });
  if (existingOutStat) {
    if (!clean) {
      throw new Error(`Output directory already exists (pass --clean to rebuild): ${resolvedOut}`);
    }
    assertCleanablePackageOutDir(resolvedOut, baseRoot, {
      marker: OPENCLAW_BUILD_MARKER,
      managedDirName: MANAGED_BUILD_DIR,
    });
  }

  assertContainedRegularFile(baseRoot, 'extensions/openclaw/package-meta.json', 'Unsafe file in OpenClaw package');
  assertContainedRegularFile(baseRoot, OPENCLAW_MANIFEST_FILE, 'Unsafe file in OpenClaw package');
  assertContainedRegularFile(baseRoot, 'package.json', 'Unsafe file in OpenClaw package');

  const meta = JSON.parse(fs.readFileSync(path.join(baseRoot, 'extensions', 'openclaw', 'package-meta.json'), 'utf8'));
  const pluginManifest = JSON.parse(fs.readFileSync(path.join(baseRoot, ...OPENCLAW_MANIFEST_FILE.split('/')), 'utf8'));

  if (!meta?.name || typeof meta.name !== 'string' || !/^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(meta.name)) {
    throw new Error('extensions/openclaw/package-meta.json must specify a valid npm package name');
  }
  if (!meta?.version || typeof meta.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(meta.version)) {
    throw new Error('extensions/openclaw/package-meta.json must specify a valid SemVer package version');
  }
  if (!Array.isArray(meta.openclawExtensions) || !meta.openclawExtensions.includes('./extensions/openclaw/index.js')) {
    throw new Error('extensions/openclaw/package-meta.json must include ./extensions/openclaw/index.js');
  }
  if (!meta?.openclawCompat?.pluginApi || typeof meta.openclawCompat.pluginApi !== 'string') {
    throw new Error('extensions/openclaw/package-meta.json must specify openclawCompat.pluginApi');
  }
  if (!pluginManifest?.id || !pluginManifest?.configSchema || !Array.isArray(pluginManifest?.providers)) {
    throw new Error('extensions/openclaw/openclaw.plugin.json must specify id, configSchema, and providers');
  }

  const runtimeFiles = traceOpenClawRuntimeClosure({
    baseRoot,
    entry: OPENCLAW_ENTRY_FILE,
    allowedRuntimeFiles,
  });

  for (const doc of OPENCLAW_DOC_FILES) {
    assertContainedRegularFile(baseRoot, doc.source, 'Unsafe file in OpenClaw package');
  }
  checkFiles([...runtimeFiles, ...OPENCLAW_DOC_FILES.map((d) => d.source)], baseRoot);

  if (clean) {
    cleanStagedBuildOutputs({
      resolvedOut,
      existingOutStat,
      packDir,
      resolvedPackDir,
      defaultPackDir,
      assertSafeOutDir: assertSafeOpenClawOutDir,
      baseRoot,
      managedDirName: MANAGED_BUILD_DIR,
      packageName: meta.name,
    });
  }

  const { runtimeBytes, publishedFiles } = stagePackageFiles({
    baseRoot,
    resolvedOut,
    markerFile: OPENCLAW_BUILD_MARKER,
    markerContent: JSON.stringify({ generatedBy: 'scripts/build-openclaw-package.mjs', package: meta.name }) + '\n',
    runtimeFiles,
    docFiles: OPENCLAW_DOC_FILES,
  });
  const manifest = {
    name: meta.name,
    version: meta.version,
    description: meta.description,
    type: 'module',
    main: './extensions/openclaw/index.js',
    exports: {
      '.': './extensions/openclaw/index.js',
    },
    license: meta.license || 'MIT',
    author: meta.author || 'shawtim',
    homepage: meta.homepage,
    repository: meta.repository,
    bugs: meta.bugs,
    keywords: meta.keywords,
    engines: meta.engines || { node: '>=22.0.0' },
    openclaw: {
      extensions: meta.openclawExtensions,
      compat: meta.openclawCompat,
      ...(meta.openclawInstall ? { install: meta.openclawInstall } : {}),
      ...(meta.openclawBuild ? { build: meta.openclawBuild } : {}),
    },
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
  const result = buildOpenClawPackage(opts);
  console.log(JSON.stringify(result));
}
