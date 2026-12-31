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

export const CLI_ENTRY_FILE = 'extensions/cli/cli.js';
export const CLI_BUILD_MARKER = '.cli-package-build-marker';

export const ALLOWED_CLI_RUNTIME_FILES = Object.freeze([
  'extensions/cli/cli.js',
  'extensions/cli/cli-args.js',
  'extensions/cli/cli-io.js',
  'extensions/cli/commands-account.js',
  'extensions/cli/commands-text.js',
  'extensions/cli/commands-media.js',
  'extensions/cli/readonly-tools.js',
  'extensions/mcp/tools.js',
  'extensions/mcp/tools-definitions.js',
  'extensions/mcp/tools-attachments.js',
  'extensions/mcp/tools-privacy.js',
  'extensions/mcp/tools-conversations.js',
  'extensions/mcp/tools-antigravity.js',
  'extensions/mcp/tools-chat.js',
  'extensions/mcp/tools-media.js',
  'extensions/mcp/tools-account.js',
  'extensions/mcp/tools-account-ui.js',
  'extensions/mcp/auth.js',
  'extensions/mcp/auth-store.js',
  'extensions/mcp/auth-account-ops.js',
  'extensions/mcp/auth-login.js',
  'extensions/mcp/antigravity-routing.js',
  'extensions/mcp/antigravity-routing-io.js',
  'extensions/mcp/antigravity-routing-models.js',
  'extensions/mcp/direct-bridge-config.js',
  'extensions/mcp/gateway-client.js',
  'extensions/mcp/settings.js',
  'extensions/mcp/account-app.js',
  'extensions/mcp/account-app-runtime.js',
  'extensions/mcp/account-app-state.js',
  'extensions/mcp/account-app-actions.js',
  'extensions/mcp/account-app-views-antigravity.js',
  'extensions/mcp/account-app-views-cards.js',
  'extensions/mcp/account-app-main.js',
  'extensions/mcp/account-app-i18n.js',
  'extensions/mcp/account-app-styles.js',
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
  'native-wire/robin-assets.mjs',
  'native-wire/robin-current.mjs',
  'native-wire/robin-video.mjs',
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
  'src/gateway/contribution-media-download.mjs',
  'src/gateway/image-download.mjs',
  'src/gateway/image-upload.mjs',
  'src/gateway/mcp-core.mjs',
  'src/gateway/mcp-tools-schema.mjs',
  'src/gateway/mcp-tool-args.mjs',
  'src/gateway/mcp-quota-summary.mjs',
  'src/gateway/native-diagnostic.mjs',
  'src/gateway/native-evidence.mjs',
  'src/gateway/native-tool-guidance.mjs',
  'src/gateway/native-frame.mjs',
  'src/gateway/native-idle.mjs',
  'src/gateway/native-media-turn.mjs',
  'src/gateway/native-image-generation.mjs',
  'src/gateway/native-music-generation.mjs',
  'src/gateway/native-video-generation.mjs',
  'src/gateway/native-video-contract.mjs',
  'src/gateway/native-video-download.mjs',
  'src/gateway/native-video-poll.mjs',
  'src/gateway/native-video-start.mjs',
  'src/gateway/native-response-limits.mjs',
  'src/gateway/native-search-citations.mjs',
  'src/gateway/native-search-diagnostic.mjs',
  'src/gateway/native-conversation-cleanup.mjs',
  'src/gateway/native-search-metadata.mjs',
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

export const CLI_DOC_FILES = Object.freeze([
  { source: 'extensions/cli/README.md', target: 'README.md' },
  { source: 'extensions/cli/SKILL.md', target: 'SKILL.md' },
  { source: 'LICENSE', target: 'LICENSE' },
  { source: 'DISCLAIMER.md', target: 'DISCLAIMER.md' },
]);

const MANAGED_BUILD_DIR = '.cli-package-build';

export function assertSafeCliOutDir(outDir, baseRoot = root) {
  return assertSafePackageOutDir(outDir, baseRoot);
}

export function traceCliRuntimeClosure({
  baseRoot = root,
  entry = CLI_ENTRY_FILE,
  allowedRuntimeFiles = ALLOWED_CLI_RUNTIME_FILES,
} = {}) {
  return traceZeroDepRuntimeClosure({
    baseRoot,
    entry,
    allowedRuntimeFiles,
    label: 'CLI',
  });
}

export function buildCliPackage({
  baseRoot = root,
  outDir = path.join(baseRoot, '.cli-package-build', 'package'),
  packDir,
  clean = false,
  pack = false,
  allowedRuntimeFiles = ALLOWED_CLI_RUNTIME_FILES,
} = {}) {
  const resolvedOut = assertSafeCliOutDir(outDir, baseRoot);
  const defaultPackDir = path.dirname(resolvedOut);
  const resolvedPackDir = packDir
    ? assertSafeCliOutDir(packDir, baseRoot)
    : pack
      ? assertSafeCliOutDir(defaultPackDir, baseRoot)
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
      marker: CLI_BUILD_MARKER,
      managedDirName: MANAGED_BUILD_DIR,
    });
  }

  assertContainedRegularFile(baseRoot, 'extensions/cli/package-meta.json', 'Unsafe file in CLI package');
  assertContainedRegularFile(baseRoot, 'package.json', 'Unsafe file in CLI package');

  const meta = JSON.parse(fs.readFileSync(path.join(baseRoot, 'extensions', 'cli', 'package-meta.json'), 'utf8'));

  if (!meta?.name || typeof meta.name !== 'string' || !/^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(meta.name)) {
    throw new Error('extensions/cli/package-meta.json must specify a valid npm package name');
  }
  if (!meta?.version || typeof meta.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(meta.version)) {
    throw new Error('extensions/cli/package-meta.json must specify a valid SemVer package version');
  }
  if (
    !meta?.bin ||
    meta.bin['gemini-app'] !== './extensions/cli/cli.js' ||
    meta.bin['gemini-app-cli'] !== './extensions/cli/cli.js'
  ) {
    throw new Error(
      'extensions/cli/package-meta.json must specify bin["gemini-app"] and bin["gemini-app-cli"] = "./extensions/cli/cli.js"',
    );
  }

  const runtimeFiles = traceCliRuntimeClosure({
    baseRoot,
    entry: CLI_ENTRY_FILE,
    allowedRuntimeFiles,
  });

  for (const doc of CLI_DOC_FILES) {
    assertContainedRegularFile(baseRoot, doc.source, 'Unsafe file in CLI package');
  }
  checkFiles([...runtimeFiles, ...CLI_DOC_FILES.map((d) => d.source)], baseRoot);

  if (clean) {
    cleanStagedBuildOutputs({
      resolvedOut,
      existingOutStat,
      packDir,
      resolvedPackDir,
      defaultPackDir,
      assertSafeOutDir: assertSafeCliOutDir,
      baseRoot,
      managedDirName: MANAGED_BUILD_DIR,
      packageName: meta.name,
    });
  }

  const { runtimeBytes, publishedFiles } = stagePackageFiles({
    baseRoot,
    resolvedOut,
    markerFile: CLI_BUILD_MARKER,
    markerContent: JSON.stringify({ generatedBy: 'scripts/build-cli-package.mjs', package: meta.name }) + '\n',
    runtimeFiles,
    docFiles: CLI_DOC_FILES,
    executableFiles: [CLI_ENTRY_FILE],
  });
  const manifest = {
    name: meta.name,
    version: meta.version,
    description: meta.description,
    type: 'module',
    bin: meta.bin,
    main: './extensions/cli/cli.js',
    exports: {
      '.': './extensions/cli/cli.js',
    },
    license: meta.license || 'MIT',
    author: meta.author || 'shawtim',
    homepage: meta.homepage,
    repository: meta.repository,
    bugs: meta.bugs,
    keywords: meta.keywords,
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
  const result = buildCliPackage(opts);
  console.log(JSON.stringify(result));
}
