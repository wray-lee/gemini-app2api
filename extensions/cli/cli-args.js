import { canonicalModel, isSynchronousThinkingLevel } from '../../src/openai-contract.mjs';
import { MAX_MCP_TOOL_IMAGES } from '../../src/gateway/mcp-core.mjs';
import {
  IMAGE_GEN_ASPECT_RATIOS,
  IMAGE_GEN_MODEL_SPECS,
  MAX_IMAGE_GEN_REFERENCE_IMAGES,
} from '../../src/gateway/native-image-generation.mjs';
import {
  MUSIC_GEN_FORMATS,
  MUSIC_GEN_MODEL_SPECS,
} from '../../src/gateway/native-music-generation.mjs';
import {
  MAX_VIDEO_GEN_REFERENCE_IMAGES,
  MAX_VIDEO_GEN_REFERENCE_VIDEOS,
  VIDEO_GEN_FORMATS,
  normalizeVideoAspectRatio,
  resolveVideoGenModelSpec,
} from '../../src/gateway/native-video-generation.mjs';
import { parseReadonlyToolsFlag } from './readonly-tools.js';
import { isUnsupportedNativeToolError } from '../../src/gateway/native-tool-guidance.mjs';

export const DEFAULT_CLI_TIMEOUT_MS = 180_000;
export const MAX_ATTACH_FILES = 16;
export const MIN_TIMEOUT_SECONDS = 1;
export const MAX_TIMEOUT_SECONDS = 600;
export const DEFAULT_MAX_TURNS = 10;
export const MAX_ALLOWED_TURNS = 32;

export const KNOWN_COMMANDS = new Set([
  'ask',
  'search',
  'image',
  'music',
  'video',
  'youtube',
  'quota',
  'history',
  'conversations',
  'check-update',
  'models',
  'login',
  'status',
  'logout',
]);

export const USAGE_ERROR_CODES = new Set([
  'CLI_USAGE',
  'UNSUPPORTED_MODEL',
  'INVALID_MODEL',
  'INVALID_THINKING_LEVEL',
  'INVALID_ARGUMENTS',
  'INVALID_RESPONSE_FORMAT',
  'INVALID_YOUTUBE_URL',
  'UNSUPPORTED_NATIVE_YOUTUBE_MODE',
  'INVALID_ASPECT_RATIO',
  'INVALID_PROMPT',
  'INVALID_OUTPUT_PATH',
]);

export function usageError(message) {
  return Object.assign(new Error(message), { code: 'CLI_USAGE', exitCode: 2 });
}

export function buildHelpText(version) {
  return `gemini-app-cli v${version}
Zero-dependency one-shot Google Gemini CLI over native HTTP/2

Usage:
  gemini-app ask [options] [prompt...]     Ask Gemini (supports piped stdin and images)
  gemini-app search [options] [query...]   Google Search-grounded query with citations
  gemini-app image [options] [prompt...]   Generate or edit images via Nano Banana (resolution varies)
  gemini-app music [options] [prompt...]   Generate full music tracks (MP3/MP4 + cover art) via Lyria 3.5
  gemini-app video [options] [prompt...]   Generate MP4 videos or animated GIFs (16:9/9:16) via Veo (AI Plus / Pro / Ultra)
  gemini-app youtube [options] <url> [prompt...]  Watch & analyze a public YouTube video
  gemini-app quota [--json]                Check subscription tier and remaining quota
  gemini-app check-update [--json]         Check npm for a newer CLI (never installs)
  gemini-app history [status]       Show this account's Gemini Apps Activity (History) setting (read-only)
  gemini-app conversations count [--json]             Show total Gemini conversation count (no titles/content)
  gemini-app conversations clear-all [--yes] [--json] Permanently delete ALL Gemini conversations on this account
  gemini-app models [--json]               List available Gemini models and context windows
  gemini-app login [--remote] [--no-accept-terms]  Sign in to Google Gemini via OAuth (accepts native Gemini Terms)
  gemini-app status                        Check authentication mode and token status (JSON)
  gemini-app logout                        Remove locally stored OAuth credentials
  gemini-app --version                     Print version
  gemini-app --help                        Show this help

Options for \`ask\`:
  -m, --model <id>         gemini-neon (default), gemini-carbon (Pro/Ultra), gemini-helium, gemini-auto
  -s, --system <text>      System instructions
      --system-file <path> Read system instructions from a local file (max 512 KiB)
  -t, --thinking <level>   0|1|2|4 or off|none|minimal|low|medium|high|xhigh (default: 2; 4=medium; ignored by gemini-auto)
  -f, --file <path|url>    Attach local file(s) or data: URL (UTF-8 text, PDF, Office .docx/.xlsx/.pptx, image, audio, video; max 16 combined)
  -i, --image <path|url>   Attach local PNG/JPEG/WebP/GIF image or data: URL (repeatable, max 16)
      --pdf <path|url>     Attach local PDF/Office/text document or data: URL (repeatable, max 16; alias: --document)
      --schema <path|json> Enforce validated JSON Schema Structured Output (file path or JSON)
      --tools <list>       Enable read-only workspace harness loop: readonly or read,grep,find,ls
      --cwd <dir>          Workspace root directory for --tools (default: current directory)
      --max-turns <n>      Max model turns for --tools loop (1..32, default: 10)
      --verbose            Print read-only tool call progress to stderr (with --tools)
  -o, --output <path>      Write final response to a file instead of stdout
      --stream             Stream output deltas as they arrive (default in plain text mode)
      --no-stream          Buffer full response before printing
      --json               Emit structured JSON output
      --timeout <seconds>  Overall timeout in seconds (1..600, default: 180)

Options for \`search\`:
  -s, --system <text>      Optional formatting or conciseness instructions
      --system-file <path> Read system instructions from a local file (max 512 KiB)
      --no-sources         Omit Markdown ### Sources section in text output
  -o, --output <path>      Write final response to a file instead of stdout
      --json               Emit structured JSON output with parsed sources
      --timeout <seconds>  Overall timeout in seconds (1..600, default: 180)

Options for \`image\`:
  -r, --reference <path|url>  Reference PNG/JPEG/WebP/GIF image for editing (repeatable, max ${MAX_IMAGE_GEN_REFERENCE_IMAGES}; alias: -i/--image)
  -a, --aspect-ratio <ratio>  Aspect ratio: 1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3, 4:5, 5:4, 21:9
  -m, --model <id>            nano-banana (default), gemini-helium, gemini-neon, gemini-auto
  -o, --output <path>         Save to file (create-only; use \`-o -\` to pipe raw image bytes to stdout)
      --json                  Emit structured JSON metadata (path, mimeType, width, height, bytes)
      --timeout <seconds>     Overall timeout in seconds (1..600, default: 180)

Options for \`music\`:
      --format <mp3|mp4>      Output format: mp3 (default, audio only) or mp4 (video with album art)
      --cover <path>          Optional create-only file path to save the 1024x1024 album cover image
  -m, --model <id>            lyria (default), lyria-3.5, gemini-auto
  -o, --output <path>         Save track to file (create-only; use \`-o -\` to pipe raw bytes to stdout)
      --json                  Emit structured JSON metadata (path, format, mimeType, durationMs, bytes)
      --timeout <seconds>     Overall timeout in seconds (1..600, default: 180)

Options for \`video\`:
      --format <mp4|gif>      Output format: mp4 (default, video with audio) or gif (animated GIF)
  -r, --reference <path|url>  Attach a reference image for image-to-video (repeatable, max 5; alias: -i/--image)
      --reference-video <path|url>  Attach a reference video for Omni 1.2 conditioning (max 1)
  -a, --aspect-ratio <ratio>  Aspect ratio: 16:9 (default, or landscape) or 9:16 (or portrait)
      --thumbnail <path>      Optional create-only file path to save the video thumbnail image
  -m, --model <id>            veo (default), veo-3, omni, omni-1.2
  -o, --output <path>         Save MP4/GIF to file (create-only; use \`-o -\` to pipe raw bytes to stdout)
      --json                  Emit structured JSON metadata (path, format, mimeType, width, height, durationMs, bytes)
      --timeout <seconds>     Overall timeout in seconds (1..600, default: 300)

Options for \`youtube\`:
  -m, --model <id>         gemini-helium (default, fast) or gemini-neon (level 2)
  -t, --thinking <level>   0..2 or off|none|minimal|low|high|xhigh (default: 1 on Helium; 2/high/xhigh only on Neon)
  -s, --system <text>      Optional formatting or conciseness instructions
      --system-file <path> Read system instructions from a local file (max 512 KiB)
  -o, --output <path>      Write final response to a file instead of stdout
      --json               Emit structured JSON output with cleanup metadata
      --timeout <seconds>  Overall timeout in seconds (1..600, default: 180)

Options for \`history\`:
      --json                   Emit structured JSON output
      --timeout <seconds>      Overall timeout per account RPC in seconds (1..15, default: 10)

Options for \`conversations\`:
      --yes                    Skip interactive DELETE ALL prompt on \`clear-all\` (required in non-TTY)
      --json                   Emit structured JSON output
      --timeout <seconds>      Overall timeout per account RPC in seconds (1..15, default: 10)

Environment variables:
  GEMINI_CLI_HOME          Custom credential directory (default: ~/.gemini-app2api-cli)
  GEMINI_CLI_AUTH_PATH     Explicit path to auth.json (also reads MCP/Pi auth.json read-only)
  HTTPS_PROXY / HTTP_PROXY / NO_PROXY

Examples:
  gemini-app ask "Explain HTTP/2 stream multiplexing in 3 bullets"
  git diff | gemini-app ask -m gemini-neon "Review this diff for regressions"
  gemini-app ask -f package.json -f src/server.mjs "Audit runtime dependencies"
  gemini-app ask --schema review.schema.json "Review this code" < patch.diff
  gemini-app ask --tools readonly --cwd . "Find all places that parse OAuth tokens"
  gemini-app ask -i screenshot.png "What is broken in this layout?"
  gemini-app search --json "Node.js 24 LTS release schedule"
  gemini-app image "Minimalist mountain wallpaper" -a 16:9 -o wallpaper.jpg
  gemini-app image "Change background to sunset" -r photo.jpg -o sunset.jpg
  gemini-app music "Upbeat lo-fi synthwave instrumental with Rhodes chords" -o track.mp3 --cover cover.jpg
`;
}

export function parseTimeoutSeconds(raw) {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < MIN_TIMEOUT_SECONDS || num > MAX_TIMEOUT_SECONDS) {
    throw usageError(`Invalid --timeout value "${raw}": expected a number between ${MIN_TIMEOUT_SECONDS} and ${MAX_TIMEOUT_SECONDS} seconds`);
  }
  return Math.round(num * 1000);
}

export function parseMaxTurns(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_ALLOWED_TURNS) {
    throw usageError(`Invalid --max-turns value "${raw}": expected an integer between 1 and ${MAX_ALLOWED_TURNS}`);
  }
  return n;
}

export function parseCommandArgs(command, rawArgs) {
  const opts = {
    help: false,
    json: false,
    stream: undefined,
    noSources: false,
    remote: false,
    yes: false,
    acceptTerms: true,
    acceptTermsFlag: false,
    noAcceptTermsFlag: false,
    verbose: false,
    model: undefined,
    system: undefined,
    systemFile: undefined,
    thinking: undefined,
    schema: undefined,
    tools: undefined,
    cwd: undefined,
    maxTurns: undefined,
    output: undefined,
    format: undefined,
    cover: undefined,
    thumbnail: undefined,
    timeoutMs: undefined,
    files: [],
    images: [],
    videos: [],
    documents: [],
    positionals: [],
  };

  const valueFlags = new Map([
    ['-m', 'model'],
    ['--model', 'model'],
    ['-s', 'system'],
    ['--system', 'system'],
    ['--system-file', 'systemFile'],
    ['-t', 'thinking'],
    ['--thinking', 'thinking'],
    ['-f', 'file'],
    ['--file', 'file'],
    ['-i', 'image'],
    ['--image', 'image'],
    ['--pdf', 'pdf'],
    ['--document', 'pdf'],
    ['-r', 'reference'],
    ['--reference', 'reference'],
    ['--reference-video', 'referenceVideo'],
    ['-a', 'aspectRatio'],
    ['--aspect-ratio', 'aspectRatio'],
    ['--schema', 'schema'],
    ['--tools', 'tools'],
    ['--cwd', 'cwd'],
    ['--max-turns', 'maxTurns'],
    ['-o', 'output'],
    ['--output', 'output'],
    ['--format', 'format'],
    ['--cover', 'cover'],
    ['--thumbnail', 'thumbnail'],
    ['--timeout', 'timeout'],
  ]);

  const allowedByCommand = {
    ask: new Set([
      'help', 'json', 'stream', 'noStream', 'verbose',
      'model', 'system', 'systemFile', 'thinking',
      'file', 'image', 'pdf', 'schema', 'tools', 'cwd', 'maxTurns',
      'output', 'timeout',
    ]),
    search: new Set(['help', 'json', 'noSources', 'system', 'systemFile', 'output', 'timeout']),
    image: new Set(['help', 'json', 'model', 'reference', 'image', 'aspectRatio', 'output', 'timeout']),
    music: new Set(['help', 'json', 'model', 'format', 'cover', 'output', 'timeout']),
    video: new Set(['help', 'json', 'model', 'format', 'reference', 'image', 'referenceVideo', 'aspectRatio', 'thumbnail', 'output', 'timeout']),
    youtube: new Set(['help', 'json', 'model', 'thinking', 'system', 'systemFile', 'output', 'timeout']),
    quota: new Set(['help', 'json', 'timeout']),
    history: new Set(['help', 'json', 'timeout']),
    conversations: new Set(['help', 'json', 'yes', 'timeout']),
    'check-update': new Set(['help', 'json']),
    models: new Set(['help', 'json']),
    login: new Set(['help', 'remote', 'acceptTerms', 'noAcceptTerms']),
    status: new Set(['help', 'json']),
    logout: new Set(['help', 'json']),
  };
  const allowed = allowedByCommand[command] || new Set(['help']);

  const assertAllowed = (key, rawFlag) => {
    if (!allowed.has(key)) {
      throw usageError(`Unknown option for \`${command}\`: ${rawFlag}`);
    }
  };

  const applyValue = (key, value, rawFlag) => {
    assertAllowed(key, rawFlag);
    if (key === 'file') {
      if (!value.trim()) throw usageError(`Option ${rawFlag} requires a non-empty file path or data: URL`);
      opts.files.push(value.trim());
      if (opts.files.length > MAX_ATTACH_FILES) {
        throw usageError(`Too many --file flags (max ${MAX_ATTACH_FILES})`);
      }
      if (command === 'ask' && opts.files.length + opts.images.length + opts.documents.length > MAX_MCP_TOOL_IMAGES) {
        throw usageError(`Too many attachments (max ${MAX_MCP_TOOL_IMAGES} combined files, images, and documents)`);
      }
      return;
    }
    if (key === 'image' || key === 'reference') {
      if (!value.trim()) throw usageError(`Option ${rawFlag} requires a non-empty file path or data: URL`);
      opts.images.push(value.trim());
      const maxImages = command === 'image'
        ? MAX_IMAGE_GEN_REFERENCE_IMAGES
        : command === 'video'
          ? MAX_VIDEO_GEN_REFERENCE_IMAGES
          : MAX_MCP_TOOL_IMAGES;
      if (opts.images.length > maxImages) {
        throw usageError(`Too many ${rawFlag} flags (max ${maxImages})`);
      }
      if (command === 'ask' && opts.files.length + opts.images.length + opts.documents.length > MAX_MCP_TOOL_IMAGES) {
        throw usageError(`Too many attachments (max ${MAX_MCP_TOOL_IMAGES} combined files, images, and documents)`);
      }
      return;
    }
    if (key === 'referenceVideo') {
      if (!value.trim()) throw usageError(`Option ${rawFlag} requires a non-empty video file path or data: URL`);
      opts.videos.push(value.trim());
      if (opts.videos.length > MAX_VIDEO_GEN_REFERENCE_VIDEOS) {
        throw usageError(`Too many ${rawFlag} flags (max ${MAX_VIDEO_GEN_REFERENCE_VIDEOS})`);
      }
      return;
    }
    if (key === 'pdf') {
      if (!value.trim()) throw usageError(`Option ${rawFlag} requires a non-empty PDF file path or data: URL`);
      opts.documents.push(value.trim());
      if (opts.files.length + opts.images.length + opts.documents.length > MAX_MCP_TOOL_IMAGES) {
        throw usageError(`Too many attachments (max ${MAX_MCP_TOOL_IMAGES} combined files, images, and documents)`);
      }
      return;
    }
    if (key === 'aspectRatio') {
      const normalized = value.trim();
      if (command === 'video') {
        try {
          opts.aspectRatio = normalizeVideoAspectRatio(normalized);
        } catch (err) {
          throw usageError(err?.publicMessage || err?.message || `Unsupported --aspect-ratio "${value}"`);
        }
        return;
      }
      if (!IMAGE_GEN_ASPECT_RATIOS.includes(normalized)) {
        throw usageError(`Unsupported --aspect-ratio "${value}". Supported: ${IMAGE_GEN_ASPECT_RATIOS.join(', ')}`);
      }
      opts.aspectRatio = normalized;
      return;
    }
    if (key === 'model' && command === 'image') {
      const normalized = canonicalModel(value.trim());
      if (!Object.hasOwn(IMAGE_GEN_MODEL_SPECS, normalized)) {
        throw usageError(`Unsupported image model "${value}". Supported: ${Object.keys(IMAGE_GEN_MODEL_SPECS).join(', ')}`);
      }
      opts.model = normalized;
      return;
    }
    if (key === 'model' && command === 'music') {
      const normalized = value.trim().toLowerCase();
      if (!Object.hasOwn(MUSIC_GEN_MODEL_SPECS, normalized)) {
        throw usageError(`Unsupported music model "${value}". Supported: ${Object.keys(MUSIC_GEN_MODEL_SPECS).join(', ')}`);
      }
      opts.model = normalized;
      return;
    }
    if (key === 'model' && command === 'video') {
      try {
        opts.model = resolveVideoGenModelSpec(value).id;
      } catch (err) {
        throw usageError(err?.publicMessage || err?.message || `Unsupported video model "${value}"`);
      }
      return;
    }
    if (key === 'format') {
      const normalized = value.trim().toLowerCase();
      const supportedFormats = command === 'video' ? VIDEO_GEN_FORMATS : MUSIC_GEN_FORMATS;
      if (!supportedFormats.includes(normalized)) {
        throw usageError(`Unsupported --format "${value}". Supported: ${supportedFormats.join(', ')}`);
      }
      opts.format = normalized;
      return;
    }
    if (key === 'cover') {
      if (!value.trim()) throw usageError(`Option ${rawFlag} requires a non-empty file path`);
      opts.cover = value.trim();
      return;
    }
    if (key === 'thumbnail') {
      if (!value.trim()) throw usageError(`Option ${rawFlag} requires a non-empty file path`);
      opts.thumbnail = value.trim();
      return;
    }
    if (key === 'tools') {
      opts.tools = parseReadonlyToolsFlag(value);
      return;
    }
    if (key === 'maxTurns') {
      opts.maxTurns = parseMaxTurns(value);
      return;
    }
    if (key === 'timeout') {
      opts.timeoutMs = parseTimeoutSeconds(value);
      return;
    }
    opts[key] = value;
  };

  const knownBooleanFlags = new Set([
    '--', '-h', '--help', '--json', '--stream', '--no-stream', '--no-sources', '--remote', '--yes', '--accept-terms', '--no-accept-terms', '--verbose',
  ]);

  let stopFlags = false;
  for (let i = 0; i < rawArgs.length; i++) {
    const token = rawArgs[i];
    if (stopFlags) {
      opts.positionals.push(token);
      continue;
    }
    if (token === '--') {
      stopFlags = true;
      continue;
    }
    if (token === '-h' || token === '--help') {
      opts.help = true;
      continue;
    }
    if (token === '--json') {
      assertAllowed('json', token);
      opts.json = true;
      continue;
    }
    if (token === '--stream') {
      assertAllowed('stream', token);
      opts.stream = true;
      continue;
    }
    if (token === '--no-stream') {
      assertAllowed('noStream', token);
      opts.stream = false;
      continue;
    }
    if (token === '--no-sources') {
      assertAllowed('noSources', token);
      opts.noSources = true;
      continue;
    }
    if (token === '--remote') {
      assertAllowed('remote', token);
      opts.remote = true;
      continue;
    }
    if (token === '--yes') {
      assertAllowed('yes', token);
      opts.yes = true;
      continue;
    }
    if (token === '--accept-terms') {
      assertAllowed('acceptTerms', token);
      if (opts.noAcceptTermsFlag) throw usageError('Cannot combine --accept-terms and --no-accept-terms');
      opts.acceptTermsFlag = true;
      opts.acceptTerms = true;
      continue;
    }
    if (token === '--no-accept-terms') {
      assertAllowed('noAcceptTerms', token);
      if (opts.acceptTermsFlag) throw usageError('Cannot combine --accept-terms and --no-accept-terms');
      opts.noAcceptTermsFlag = true;
      opts.acceptTerms = false;
      continue;
    }
    if (token === '--verbose') {
      assertAllowed('verbose', token);
      opts.verbose = true;
      continue;
    }

    if (token.startsWith('--') && token.includes('=')) {
      const eq = token.indexOf('=');
      const flag = token.slice(0, eq);
      const val = token.slice(eq + 1);
      const key = valueFlags.get(flag);
      if (!key) throw usageError(`Unknown option: ${flag}`);
      applyValue(key, val, flag);
      continue;
    }

    const mapped = valueFlags.get(token);
    if (mapped) {
      if (i + 1 >= rawArgs.length) {
        throw usageError(`Missing value for option ${token}`);
      }
      const next = rawArgs[i + 1];
      if (mapped !== 'system' && (knownBooleanFlags.has(next) || valueFlags.has(next))) {
        throw usageError(`Missing value for option ${token} (got option ${next})`);
      }
      applyValue(mapped, rawArgs[++i], token);
      continue;
    }

    if (token.startsWith('-') && token.length > 1) {
      throw usageError(`Unknown option: ${token}`);
    }
    opts.positionals.push(token);
  }

  if (opts.system !== undefined && opts.systemFile !== undefined) {
    throw usageError('Specify either --system or --system-file, not both');
  }
  if (!opts.tools && (opts.cwd !== undefined || opts.maxTurns !== undefined)) {
    throw usageError('`--cwd` and `--max-turns` require `--tools` (e.g. `--tools readonly`)');
  }
  return opts;
}

export function normalizeCitations(annotations) {
  if (!Array.isArray(annotations) || !annotations.length) return [];
  const seen = new Set();
  const list = [];
  for (const item of annotations) {
    const citation = item?.url_citation ?? item;
    const url = typeof citation?.url === 'string' ? citation.url.trim() : '';
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = typeof citation?.title === 'string' && citation.title.trim() ? citation.title.trim() : url;
    list.push({ title, url });
  }
  return list;
}

export function buildImageArgs(imageInputs) {
  if (!imageInputs.length) return undefined;
  return imageInputs.map((entry) => (entry.startsWith('data:') ? { url: entry } : { path: entry }));
}

export function parseThinkingArg(raw) {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (isSynchronousThinkingLevel(n)) return n;
  }
  return trimmed;
}

export function emitCliError(stderr, err, { json = false, formatError } = {}) {
  const message = typeof formatError === 'function' ? formatError(err) : err?.message || String(err);
  const code = typeof err?.code === 'string' && err.code ? err.code : 'CLI_ERROR';
  const committed = err?.generationCommitted === true;
  const nonRetryable = committed || err?.retryable === false || isUnsupportedNativeToolError(err);
  if (json) {
    stderr.write(
      JSON.stringify({
        ok: false,
        code,
        error: message,
        ...(nonRetryable ? { retryable: false } : {}),
        ...(committed ? { generationCommitted: true } : {}),
        ...(err?.turns !== undefined ? { turns: err.turns } : {}),
        ...(Array.isArray(err?.toolCalls) ? { toolCalls: err.toolCalls } : {}),
      }) + '\n',
    );
  } else {
    stderr.write(`Error: ${message}${committed ? ' (Generation already committed upstream; do not blindly retry.)' : ''}\n`);
  }
}
