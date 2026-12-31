import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  root,
  checkFiles,
  assertContainedRegularFile,
} from './release-files.mjs';
import {
  assertSafePackageOutDir,
  assertCleanablePackageOutDir,
  traceZeroDepRuntimeClosure,
  cleanStagedBuildOutputs,
  stagePackageFiles,
  packStagedPackage,
  parsePackageBuilderArgs,
} from './lib/package-builder.mjs';

export const OPENCODE_ENTRY_FILE = 'extensions/opencode/index.js';
export const OPENCODE_SERVER_ENTRY_FILE = 'extensions/opencode/server.js';
export const OPENCODE_V2_ENTRY_FILE = 'extensions/opencode/v2.js';
export const OPENCODE_ENTRY_FILES = Object.freeze([
  OPENCODE_ENTRY_FILE,
  OPENCODE_SERVER_ENTRY_FILE,
  OPENCODE_V2_ENTRY_FILE,
]);
export const OPENCODE_BUILD_MARKER = '.opencode-package-build-marker';

export const ALLOWED_OPENCODE_RUNTIME_FILES = Object.freeze([
  'extensions/opencode/index.js',
  'extensions/opencode/plugin.js',
  'extensions/opencode/server.js',
  'extensions/opencode/account-state.js',
  'extensions/opencode/v2.js',
  'extensions/opencode/v2-bridge.js',
  'extensions/opencode/v2-oauth.js',
  'extensions/opencode/models.js',
  'extensions/opencode/auth.js',
  'extensions/opencode/fetch.js',
  'extensions/opencode/fetch-http.js',
  'extensions/opencode/fetch-cleanup.js',
  'extensions/opencode/fetch-sse.js',
  'extensions/opencode/media.js',
  'extensions/opencode/icon.js',
  'extensions/pi/auth.js',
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
  'src/gateway/quota.mjs',
  'src/gateway/quota-transport.mjs',
  'src/gateway/soft-error.mjs',
  'src/gateway/structured-output.mjs',
  'src/gateway/subscription-transport.mjs',
  'src/gateway/subscription.mjs',
  'src/gateway/terms.mjs',
]);

export const OPENCODE_DOC_FILES = Object.freeze([
  { source: 'extensions/opencode/README.md', target: 'README.md' },
  { source: 'LICENSE', target: 'LICENSE' },
  { source: 'DISCLAIMER.md', target: 'DISCLAIMER.md' },
]);

const MANAGED_BUILD_DIR = '.opencode-package-build';

export function assertSafeOpenCodeOutDir(outDir, baseRoot = root) {
  return assertSafePackageOutDir(outDir, baseRoot);
}

export function traceOpenCodeRuntimeClosure({
  baseRoot = root,
  entry = OPENCODE_ENTRY_FILES,
  allowedRuntimeFiles = ALLOWED_OPENCODE_RUNTIME_FILES,
} = {}) {
  return traceZeroDepRuntimeClosure({
    baseRoot,
    entry,
    allowedRuntimeFiles,
    label: 'OpenCode',
  });
}

export function buildOpenCodePackage({
  baseRoot = root,
  outDir = path.join(baseRoot, '.opencode-package-build', 'package'),
  packDir,
  clean = false,
  pack = false,
  allowedRuntimeFiles = ALLOWED_OPENCODE_RUNTIME_FILES,
} = {}) {
  const resolvedOut = assertSafeOpenCodeOutDir(outDir, baseRoot);
  const defaultPackDir = path.dirname(resolvedOut);
  const resolvedPackDir = packDir
    ? assertSafeOpenCodeOutDir(packDir, baseRoot)
    : pack
      ? assertSafeOpenCodeOutDir(defaultPackDir, baseRoot)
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
      marker: OPENCODE_BUILD_MARKER,
      managedDirName: MANAGED_BUILD_DIR,
    });
  }

  assertContainedRegularFile(baseRoot, 'extensions/opencode/package.json', 'Unsafe file in OpenCode package');
  assertContainedRegularFile(baseRoot, 'package.json', 'Unsafe file in OpenCode package');

  const meta = JSON.parse(fs.readFileSync(path.join(baseRoot, 'extensions', 'opencode', 'package.json'), 'utf8'));

  if (!meta?.name || typeof meta.name !== 'string' || !/^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(meta.name)) {
    throw new Error('extensions/opencode/package.json must specify a valid npm package name');
  }
  if (!meta?.version || typeof meta.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(meta.version)) {
    throw new Error('extensions/opencode/package.json must specify a valid SemVer package version');
  }

  const runtimeFiles = traceOpenCodeRuntimeClosure({
    baseRoot,
    entry: OPENCODE_ENTRY_FILES,
    allowedRuntimeFiles,
  });

  for (const doc of OPENCODE_DOC_FILES) {
    assertContainedRegularFile(baseRoot, doc.source, 'Unsafe file in OpenCode package');
  }
  checkFiles([...runtimeFiles, ...OPENCODE_DOC_FILES.map((d) => d.source)], baseRoot);

  if (clean) {
    cleanStagedBuildOutputs({
      resolvedOut,
      existingOutStat,
      packDir,
      resolvedPackDir,
      defaultPackDir,
      assertSafeOutDir: assertSafeOpenCodeOutDir,
      baseRoot,
      managedDirName: MANAGED_BUILD_DIR,
      packageName: meta.name,
    });
  }

  const { runtimeBytes, publishedFiles } = stagePackageFiles({
    baseRoot,
    resolvedOut,
    markerFile: OPENCODE_BUILD_MARKER,
    markerContent: JSON.stringify({ generatedBy: 'scripts/build-opencode-package.mjs', package: meta.name }) + '\n',
    runtimeFiles,
    docFiles: OPENCODE_DOC_FILES,
  });
  const manifest = {
    name: meta.name,
    version: meta.version,
    description: meta.description,
    type: 'module',
    main: './extensions/opencode/index.js',
    exports: {
      '.': './extensions/opencode/index.js',
      './server': './extensions/opencode/server.js',
    },
    license: meta.license || 'MIT',
    author: meta.author || 'shawtim',
    homepage: meta.homepage,
    repository: meta.repository,
    bugs: meta.bugs,
    keywords: meta.keywords,
    ...(meta.magpie ? { magpie: meta.magpie } : {}),
    engines: meta.engines || { node: '>=22.0.0' },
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
  const result = buildOpenCodePackage(opts);
  console.log(JSON.stringify(result));
}
