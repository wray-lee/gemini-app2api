import { EventEmitter } from 'node:events';
import { MODEL_SPECS, canonicalModel, ignoresThinkingInput, isNativeYoutubeModeAllowed, extractPublicYouTubeVideoId } from '../openai-contract.mjs';
import { decodeDocumentDataUrl, decodeImageDataUrl } from '../image-input.mjs';
import { sortQuotaUsageRows } from './quota.mjs';
import {
  IMAGE_GEN_ASPECT_RATIOS,
  IMAGE_GEN_QUALITY_INPUTS,
  MAX_IMAGE_GEN_REFERENCE_IMAGES,
  normalizeImageGenerationRequest,
} from './native-image-generation.mjs';
import {
  MUSIC_GEN_FORMATS,
  normalizeMusicGenerationRequest,
} from './native-music-generation.mjs';
import {
  MAX_VIDEO_GEN_REFERENCE_IMAGES,
  VIDEO_GEN_ASPECT_RATIOS,
  VIDEO_GEN_FORMATS,
  normalizeVideoGenerationRequest,
} from './native-video-generation.mjs';

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
export const DEFAULT_MCP_PROTOCOL_VERSION = SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
export const MAX_MCP_TOOL_IMAGES = 16;

export const MCP_THINKING_LEVEL_MAP = Object.freeze({
  off: 0,
  none: 0,
  minimal: 0,
  low: 1,
  medium: 2,
  high: 2,
  xhigh: 2,
});

export function buildMcpToolDefinitions({ allowLocalImagePaths = false, allowOutputPath = false, models = Object.keys(MODEL_SPECS), includeYoutube = false } = {}) {
  const imageItemProperties = {
    url: {
      type: 'string',
      description: 'data:image/(png|jpeg|webp|gif);base64,... URL.',
    },
    ...(allowLocalImagePaths
      ? {
          path: {
            type: 'string',
            description: 'Local PNG/JPEG/WebP/GIF path (max 20 MiB).',
          },
        }
      : {}),
  };

  const documentItemProperties = {
    url: {
      type: 'string',
      description: 'data:application/pdf;base64,... URL.',
    },
    ...(allowLocalImagePaths
      ? {
          path: {
            type: 'string',
            description: 'Local PDF path (max 20 MiB).',
          },
        }
      : {}),
  };

  return Object.freeze([
    {
      name: 'ask_gemini',
      description: 'Ask Gemini (256k Neon/Carbon/Helium; 128k Flash Lite or Auto) for review, long-context, PDF, or image analysis.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['prompt'],
        properties: {
          prompt: {
            type: 'string',
            description: 'Prompt or question for Gemini.',
          },
          system: {
            type: 'string',
            description: 'Optional system instructions.',
          },
          model: {
            type: 'string',
            enum: [...models],
            description:
              'Model ID (omit to use default): gemini-neon (256k), gemini-carbon (Pro/Ultra, 256k), gemini-helium (fast, 256k)' +
              (models.includes('gemini-auto') ? ', gemini-auto (Free/dynamic, 128k, ignores thinking_level).' : '.'),
          },
          thinking_level: {
            oneOf: [
              { type: 'integer', minimum: 0, maximum: 2 },
              { type: 'string', enum: ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'] },
            ],
            description: 'Thinking depth: 0/off/minimal, 1/low, 2/medium/high (default: 2). Ignored by models without a thinking control (gemini-auto).',
          },
          images: {
            type: 'array',
            maxItems: MAX_MCP_TOOL_IMAGES,
            description: allowLocalImagePaths
              ? 'Optional PNG/JPEG/WebP/GIF files or data URLs (max 16 combined with documents).'
              : 'Optional inline data:image/... URLs (max 16 combined with documents).',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: imageItemProperties,
            },
          },
          documents: {
            type: 'array',
            maxItems: MAX_MCP_TOOL_IMAGES,
            description: allowLocalImagePaths
              ? 'Optional PDF files or data:application/pdf;base64,... URLs (max 16 combined with images).'
              : 'Optional inline data:application/pdf;base64,... URLs (max 16 combined with images).',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: documentItemProperties,
            },
          },
        },
      },
    },
    {
      name: 'gemini_search',
      description: 'Google Search via Gemini Auto in temporary chat. Requires a verified Google invocation; includes citations when available.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: {
            type: 'string',
            description: 'Public web search query (max 16 KiB by default; configurable via GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES).',
          },
          system: {
            type: 'string',
            description: 'Optional formatting instructions.',
          },
        },
      },
    },
    ...(includeYoutube
      ? [
          {
            name: 'gemini_youtube',
            description: 'Analyze a public YouTube video via Gemini youtube_tool (non-temporary chat; best-effort cleanup).',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              required: ['url'],
              properties: {
                url: {
                  type: 'string',
                  description: 'Public YouTube URL (watch, youtu.be, shorts, live).',
                },
                prompt: {
                  type: 'string',
                  description: 'Question or analysis request (default: summary with timestamps).',
                },
                system: {
                  type: 'string',
                  description: 'Optional formatting instructions.',
                },
                model: {
                  type: 'string',
                  enum: ['gemini-helium', 'gemini-neon'],
                  description: 'gemini-helium (default) or gemini-neon (thinking 2).',
                },
                thinking_level: {
                  oneOf: [
                    { type: 'integer', minimum: 0, maximum: 2 },
                    { type: 'string', enum: ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'] },
                  ],
                  description: '0..2 on gemini-helium (default: 1), or 2 on gemini-neon.',
                },
              },
            },
          },
        ]
      : []),
    {
      name: 'gemini_generate_image',
      description: 'Generate or edit an image via Nano Banana (temporaryChat: true; supports aspect_ratio and reference images).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['prompt'],
        properties: {
          prompt: {
            type: 'string',
            description: 'Image description or editing instruction.',
          },
          aspect_ratio: {
            type: 'string',
            enum: [...IMAGE_GEN_ASPECT_RATIOS],
            description: 'Optional aspect ratio (e.g. "1:1", "16:9", "9:16").',
          },
          quality: {
            type: 'string',
            enum: [...IMAGE_GEN_QUALITY_INPUTS],
            description: 'Account tier preference: "auto" (default: prefer Pro/Ultra with fallback), "high"/"hd" (confirmed Pro/Ultra only), or "standard" (prefer Free/Plus). Even "high" can return 1024×1024; resolution is not guaranteed.',
          },
          images: {
            type: 'array',
            maxItems: MAX_IMAGE_GEN_REFERENCE_IMAGES,
            description: allowLocalImagePaths
              ? `Optional reference images for editing (max ${MAX_IMAGE_GEN_REFERENCE_IMAGES}).`
              : `Optional inline reference data:image/... URLs (max ${MAX_IMAGE_GEN_REFERENCE_IMAGES}).`,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: imageItemProperties,
            },
          },
          ...(allowOutputPath
            ? {
                output_path: {
                  type: 'string',
                  description: 'Optional local path to save the image (default: temp dir).',
                },
              }
            : {}),
        },
      },
    },
    {
      name: 'gemini_generate_music',
      description: 'Generate an original MP3/MP4 music track (optional cover art) via Lyria 3.5 (temporaryChat: true).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['prompt'],
        properties: {
          prompt: {
            type: 'string',
            description: 'Style, mood, instruments, tempo, or lyrics.',
          },
          format: {
            type: 'string',
            enum: [...MUSIC_GEN_FORMATS],
            description: '"mp3" (default) or "mp4" (with cover art).',
          },
          include_cover: {
            type: 'boolean',
            description: 'Also download 1024x1024 album cover art.',
          },
          ...(allowOutputPath
            ? {
                output_path: {
                  type: 'string',
                  description: 'Optional local path for MP3/MP4 (default: temp dir).',
                },
                cover_output_path: {
                  type: 'string',
                  description: 'Optional local path for cover art (implies include_cover: true).',
                },
              }
            : {}),
        },
      },
    },
    {
      name: 'gemini_generate_video',
      description: allowOutputPath
        ? 'Generate a 16:9/9:16 MP4 video or animated GIF via Veo (optional reference images; AI Plus/Pro/Ultra; non-temporary chat with best-effort cleanup).'
        : 'Generate a 16:9/9:16 MP4 video or animated GIF via Veo (optional reference images; AI Plus/Pro/Ultra; non-temporary chat with best-effort cleanup; HTTP /mcp 5.5 MiB inline cap).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['prompt'],
        properties: {
          prompt: {
            type: 'string',
            description: 'Scene, motion, camera, lighting, or audio description.',
          },
          aspect_ratio: {
            type: 'string',
            enum: [...VIDEO_GEN_ASPECT_RATIOS],
            description: '"16:9" (default) or "9:16".',
          },
          format: {
            type: 'string',
            enum: [...VIDEO_GEN_FORMATS],
            description: '"mp4" (default, video with audio) or "gif" (animated GIF).',
          },
          images: {
            type: 'array',
            maxItems: MAX_VIDEO_GEN_REFERENCE_IMAGES,
            description: allowLocalImagePaths
              ? `Optional reference images for image-to-video (max ${MAX_VIDEO_GEN_REFERENCE_IMAGES}).`
              : `Optional inline reference data:image/... URLs for image-to-video (max ${MAX_VIDEO_GEN_REFERENCE_IMAGES}).`,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: imageItemProperties,
            },
          },
          include_thumbnail: {
            type: 'boolean',
            description: 'Also download the video thumbnail image.',
          },
          ...(allowOutputPath
            ? {
                output_path: {
                  type: 'string',
                  description: 'Optional local path for MP4/GIF (default: temp dir).',
                },
                thumbnail_output_path: {
                  type: 'string',
                  description: 'Optional local path for thumbnail (implies include_thumbnail: true).',
                },
              }
            : {}),
        },
      },
    },
    {
      name: 'gemini_quota',
      description: 'Check Gemini account availability, tier, and quota windows.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
    },
  ]);
}

export function normalizeMcpThinkingLevel(raw) {
  if (raw === undefined || raw === null) return 2;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 2) return raw;
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (Object.hasOwn(MCP_THINKING_LEVEL_MAP, key)) return MCP_THINKING_LEVEL_MAP[key];
  }
  throw Object.assign(
    new Error('Invalid `thinking_level`: expected 0..2 or one of off, none, minimal, low, medium, high, xhigh'),
    { code: 'INVALID_THINKING_LEVEL' },
  );
}

export function formatMcpCitationsMarkdown(annotations) {
  if (!Array.isArray(annotations) || !annotations.length) return '';
  const seen = new Set();
  const lines = [];
  for (const item of annotations) {
    const citation = item?.url_citation ?? item;
    const url = typeof citation?.url === 'string' ? citation.url.trim() : '';
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = typeof citation?.title === 'string' && citation.title.trim() ? citation.title.trim() : url;
    lines.push(`- [${title}](${url})`);
  }
  return lines.length ? `\n\n### Sources\n${lines.join('\n')}` : '';
}

// Caller thinking hints are only meaningful once the effective model is known: worker default
// models, gateway Auto probes and Free-tier fallbacks can resolve to a fixed-level or Auto model
// that ignores thinking input instead of rejecting it. Deferred arguments (deferThinking) carry the
// raw hint and `applyAskGeminiThinking()` resolves or strips it after the effective model is known.
export function applyAskGeminiThinking(payload, effectiveModel, { nativeTool = false } = {}) {
  if (ignoresThinkingInput(effectiveModel, { nativeTool })) {
    if (!['thinking_level', 'reasoning_effort', 'reasoning'].some(key => Object.hasOwn(payload, key))) return payload;
    const { thinking_level: _t, reasoning_effort: _e, reasoning: _r, ...rest } = payload;
    return rest;
  }
  const raw = Object.hasOwn(payload, 'thinking_level') ? payload.thinking_level : undefined;
  const level = normalizeMcpThinkingLevel(raw);
  return payload.thinking_level === level ? payload : { ...payload, thinking_level: level };
}

export function normalizeAskGeminiArgs(args, { allowedModels = Object.keys(MODEL_SPECS), loadImages, loadDocuments, deferInlineDecode = false, deferThinking = false } = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const prompt = typeof args.prompt === 'string' ? args.prompt : '';
  if (!prompt.trim()) {
    throw Object.assign(new Error('`prompt` must be a non-empty string'), { code: 'INVALID_ARGUMENTS' });
  }
  const system = args.system === undefined ? '' : typeof args.system === 'string' ? args.system : null;
  if (system === null) {
    throw Object.assign(new Error('`system` must be a string'), { code: 'INVALID_ARGUMENTS' });
  }
  const rawModel = args.model === undefined ? 'gemini-neon' : args.model;
  if (typeof rawModel !== 'string') {
    throw Object.assign(new Error('`model` must be a string'), { code: 'UNSUPPORTED_MODEL' });
  }
  const model = canonicalModel(rawModel.trim());
  if (!allowedModels.includes(model)) {
    throw Object.assign(new Error(`Unsupported model "${rawModel}". Supported: ${allowedModels.join(', ')}`), {
      code: 'UNSUPPORTED_MODEL',
    });
  }
  // A fixed-level model (and Auto smart selection) has no thinking control: caller hints are
  // ignored rather than rejected, and the field is omitted from the payload entirely.
  const ignoreThinking = ignoresThinkingInput(model);
  const deferThinkingNow = deferThinking && !ignoreThinking;
  const thinkingLevel = ignoreThinking || deferThinkingNow ? null : normalizeMcpThinkingLevel(args.thinking_level);
  if (
    Array.isArray(args.images) &&
    Array.isArray(args.documents) &&
    args.images.length + args.documents.length > MAX_MCP_TOOL_IMAGES
  ) {
    throw Object.assign(
      new Error(`Too many attachments (max ${MAX_MCP_TOOL_IMAGES} combined images and PDF documents)`),
      { code: 'IMAGE_COUNT_EXCEEDED' },
    );
  }
  const imageParts = loadImages ? loadImages(args.images) : loadInlineOnlyImageParts(args.images, { validate: !deferInlineDecode });
  const documentParts = loadDocuments ? loadDocuments(args.documents) : loadInlineOnlyDocumentParts(args.documents, { validate: !deferInlineDecode });
  const attachments = [...imageParts, ...documentParts];
  if (attachments.length > MAX_MCP_TOOL_IMAGES) {
    throw Object.assign(
      new Error(`Too many attachments (max ${MAX_MCP_TOOL_IMAGES} combined images and PDF documents)`),
      { code: 'IMAGE_COUNT_EXCEEDED' },
    );
  }
  const messages = [];
  if (system.trim()) messages.push({ role: 'system', content: system });
  messages.push({
    role: 'user',
    content: attachments.length ? [{ type: 'text', text: prompt }, ...attachments] : prompt,
  });
  return {
    model,
    messages,
    ...(ignoreThinking
      ? {}
      : deferThinkingNow
        ? (args.thinking_level !== undefined ? { thinking_level: args.thinking_level } : {})
        : { thinking_level: thinkingLevel }),
  };
}

export function normalizeGeminiSearchArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const query = typeof args.query === 'string' ? args.query : '';
  if (!query.trim()) {
    throw Object.assign(new Error('`query` must be a non-empty string'), { code: 'INVALID_ARGUMENTS' });
  }
  const system = args.system === undefined ? '' : typeof args.system === 'string' ? args.system : null;
  if (system === null) {
    throw Object.assign(new Error('`system` must be a string'), { code: 'INVALID_ARGUMENTS' });
  }
  const messages = [];
  if (system.trim()) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: query });
  return {
    model: 'gemini-auto',
    native_search: true,
    messages,
  };
}

export function normalizeGeminiYoutubeArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const videoId = extractPublicYouTubeVideoId(args.url);
  if (!videoId) {
    throw Object.assign(
      new Error('Invalid `url` (INVALID_YOUTUBE_URL): expected a public YouTube video URL (youtube.com/watch?v=..., youtu.be/..., youtube.com/shorts/..., or youtube.com/live/...).'),
      { code: 'INVALID_YOUTUBE_URL', status: 400 },
    );
  }
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const rawPrompt = args.prompt === undefined ? '' : typeof args.prompt === 'string' ? args.prompt.trim() : null;
  if (rawPrompt === null) {
    throw Object.assign(new Error('`prompt` must be a string'), { code: 'INVALID_ARGUMENTS' });
  }
  const system = args.system === undefined ? '' : typeof args.system === 'string' ? args.system : null;
  if (system === null) {
    throw Object.assign(new Error('`system` must be a string'), { code: 'INVALID_ARGUMENTS' });
  }
  const rawModel = args.model === undefined ? 'gemini-helium' : args.model;
  if (typeof rawModel !== 'string') {
    throw Object.assign(new Error('`model` must be a string'), { code: 'UNSUPPORTED_MODEL' });
  }
  const model = canonicalModel(rawModel.trim());
  const defaultThinking = model === 'gemini-helium' ? 1 : 2;
  const thinkingLevel = args.thinking_level === undefined || args.thinking_level === null
    ? defaultThinking
    : normalizeMcpThinkingLevel(args.thinking_level);
  if (!isNativeYoutubeModeAllowed(model, thinkingLevel)) {
    throw Object.assign(
      new Error(`Unsupported model/thinking_level for gemini_youtube (${model}, level ${thinkingLevel}). Supported: gemini-helium (0..2) or gemini-neon (2).`),
      { code: 'UNSUPPORTED_NATIVE_YOUTUBE_MODE' },
    );
  }
  const userText = rawPrompt
    ? `Analyze this YouTube video (${canonicalUrl}): ${rawPrompt}`
    : `Watch and summarize this YouTube video (${canonicalUrl}) with key takeaways and timestamps.`;
  const messages = [];
  if (system.trim()) messages.push({ role: 'system', content: system.trim() });
  messages.push({ role: 'user', content: userText });
  return {
    model,
    thinking_level: thinkingLevel,
    native_youtube: true,
    messages,
  };
}

export function normalizeGeminiGenerateImageArgs(
  args,
  {
    allowOutputPath = false,
    allowAutoModel = false,
    maxPromptBytes,
    maxReferenceImages = MAX_IMAGE_GEN_REFERENCE_IMAGES,
    defaultModel = 'nano-banana',
    loadReferenceImages,
  } = {},
) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const outputPath = args.output_path === undefined || args.output_path === null
    ? null
    : typeof args.output_path === 'string' && args.output_path.trim()
      ? args.output_path.trim()
      : (() => {
          throw Object.assign(new Error('`output_path` must be a non-empty string'), { code: 'INVALID_ARGUMENTS' });
        })();
  if (outputPath && !allowOutputPath) {
    throw Object.assign(
      new Error('`output_path` is only supported in local stdio MCP mode, not on HTTP /mcp.'),
      { code: 'OUTPUT_PATH_DISABLED' },
    );
  }
  const effectiveMaxRefs =
    Number.isSafeInteger(maxReferenceImages) && maxReferenceImages > 0
      ? Math.min(maxReferenceImages, MAX_IMAGE_GEN_REFERENCE_IMAGES)
      : MAX_IMAGE_GEN_REFERENCE_IMAGES;
  let rawImages;
  if (args.images !== undefined) {
    if (!Array.isArray(args.images)) {
      throw Object.assign(new Error('`images` must be an array'), { code: 'INVALID_ARGUMENTS' });
    }
    if (args.images.length > effectiveMaxRefs) {
      throw Object.assign(
        new Error(`Too many reference images (max ${effectiveMaxRefs})`),
        { code: 'IMAGE_COUNT_EXCEEDED' },
      );
    }
    rawImages = loadReferenceImages
      ? loadReferenceImages(args.images)
      : loadInlineOnlyImageParts(args.images, { validate: false }).map((part) => part.image_url.url);
  }
  const normalized = normalizeImageGenerationRequest(
    {
      prompt: args.prompt,
      model: defaultModel,
      ...(args.aspect_ratio !== undefined ? { aspect_ratio: args.aspect_ratio } : {}),
      ...(args.quality !== undefined ? { quality: args.quality } : {}),
      ...(rawImages !== undefined ? { images: rawImages } : {}),
    },
    {
      maxReferenceImages: effectiveMaxRefs,
      defaultModel,
      allowAutoModel,
      allowNullQuality: false,
      ...(maxPromptBytes !== undefined ? { maxPromptBytes } : {}),
    },
  );
  return { ...normalized, outputPath };
}

export function normalizeGeminiGenerateMusicArgs(
  args,
  {
    allowOutputPath = false,
    allowModel = false,
    allowAutoModel = false,
    maxPromptBytes,
    defaultModel = 'lyria',
  } = {},
) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const parseOptionalPath = (raw, fieldName) => {
    if (raw === undefined || raw === null) return null;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    throw Object.assign(new Error(`\`${fieldName}\` must be a non-empty string`), { code: 'INVALID_ARGUMENTS' });
  };
  const outputPath = parseOptionalPath(args.output_path, 'output_path');
  const coverOutputPath = parseOptionalPath(args.cover_output_path, 'cover_output_path');
  if ((outputPath || coverOutputPath) && !allowOutputPath) {
    throw Object.assign(
      new Error('`output_path` and `cover_output_path` are only supported in local stdio MCP mode, not on HTTP /mcp.'),
      { code: 'OUTPUT_PATH_DISABLED' },
    );
  }
  const nativeBody = { ...args };
  delete nativeBody.output_path;
  delete nativeBody.cover_output_path;
  if (!allowModel && Object.hasOwn(nativeBody, 'model')) {
    throw Object.assign(new Error('Unsupported argument "model"'), { code: 'INVALID_ARGUMENTS' });
  }
  if (coverOutputPath) {
    if (nativeBody.include_cover === false) {
      throw Object.assign(
        new Error('Cannot specify `cover_output_path` when `include_cover` is false.'),
        { code: 'INVALID_ARGUMENTS' },
      );
    }
    if (nativeBody.include_cover === undefined || nativeBody.include_cover === null) {
      nativeBody.include_cover = true;
    }
  }
  const normalized = normalizeMusicGenerationRequest(nativeBody, {
    defaultModel,
    allowAutoModel,
    ...(maxPromptBytes !== undefined ? { maxPromptBytes } : {}),
  });
  return { ...normalized, outputPath, coverOutputPath };
}

export function normalizeGeminiGenerateVideoArgs(
  args,
  {
    allowOutputPath = false,
    allowModel = false,
    maxPromptBytes,
    maxReferenceImages = MAX_VIDEO_GEN_REFERENCE_IMAGES,
    defaultModel = 'veo',
    loadReferenceImages,
  } = {},
) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('Invalid arguments object'), { code: 'INVALID_ARGUMENTS' });
  }
  const parseOptionalPath = (raw, fieldName) => {
    if (raw === undefined || raw === null) return null;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    throw Object.assign(new Error(`\`${fieldName}\` must be a non-empty string`), { code: 'INVALID_ARGUMENTS' });
  };
  const outputPath = parseOptionalPath(args.output_path, 'output_path');
  const thumbnailOutputPath = parseOptionalPath(args.thumbnail_output_path, 'thumbnail_output_path');
  if ((outputPath || thumbnailOutputPath) && !allowOutputPath) {
    throw Object.assign(
      new Error('`output_path` and `thumbnail_output_path` are only supported in local stdio MCP mode, not on HTTP /mcp.'),
      { code: 'OUTPUT_PATH_DISABLED' },
    );
  }
  const effectiveMaxRefs =
    Number.isSafeInteger(maxReferenceImages) && maxReferenceImages > 0
      ? Math.min(maxReferenceImages, MAX_VIDEO_GEN_REFERENCE_IMAGES)
      : MAX_VIDEO_GEN_REFERENCE_IMAGES;
  const nativeBody = { ...args };
  delete nativeBody.output_path;
  delete nativeBody.thumbnail_output_path;
  if (!allowModel && Object.hasOwn(nativeBody, 'model')) {
    throw Object.assign(new Error('Unsupported argument "model"'), { code: 'INVALID_ARGUMENTS' });
  }
  if (nativeBody.images !== undefined) {
    if (!Array.isArray(nativeBody.images)) {
      throw Object.assign(new Error('`images` must be an array'), { code: 'INVALID_ARGUMENTS' });
    }
    if (nativeBody.images.length > effectiveMaxRefs) {
      throw Object.assign(
        new Error(`Too many reference images (max ${effectiveMaxRefs})`),
        { code: 'IMAGE_COUNT_EXCEEDED' },
      );
    }
    nativeBody.images = loadReferenceImages
      ? loadReferenceImages(nativeBody.images)
      : loadInlineOnlyImageParts(nativeBody.images, { validate: false }).map((part) => part.image_url.url);
  }
  if (thumbnailOutputPath) {
    if (nativeBody.include_thumbnail === false) {
      throw Object.assign(
        new Error('Cannot specify `thumbnail_output_path` when `include_thumbnail` is false.'),
        { code: 'INVALID_ARGUMENTS' },
      );
    }
    if (nativeBody.include_thumbnail === undefined || nativeBody.include_thumbnail === null) {
      nativeBody.include_thumbnail = true;
    }
  }
  const normalized = normalizeVideoGenerationRequest(nativeBody, {
    defaultModel,
    maxReferenceImages: effectiveMaxRefs,
    ...(maxPromptBytes !== undefined ? { maxPromptBytes } : {}),
  });
  return { ...normalized, outputPath, thumbnailOutputPath };
}

export function loadInlineOnlyImageParts(images, { validate = true } = {}) {
  if (images === undefined) return [];
  if (!Array.isArray(images)) {
    throw Object.assign(new Error('`images` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (images.length > MAX_MCP_TOOL_IMAGES) {
    throw Object.assign(new Error(`Too many images (max ${MAX_MCP_TOOL_IMAGES})`), { code: 'IMAGE_COUNT_EXCEEDED' });
  }
  const parts = [];
  for (const item of images) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw Object.assign(new Error('Each image entry must be an object with `url`'), { code: 'INVALID_ARGUMENTS' });
    }
    if (item.path !== undefined) {
      throw Object.assign(
        new Error('Local filesystem `images[].path` is disabled on HTTP /mcp; pass inline `data:image/...` in `url` instead.'),
        { code: 'LOCAL_IMAGE_PATH_DISABLED' },
      );
    }
    if (typeof item.url !== 'string' || !item.url.trim()) {
      throw Object.assign(new Error('Each image entry must specify an inline `data:image/...` `url`'), {
        code: 'INVALID_ARGUMENTS',
      });
    }
    const rawUrl = item.url.trim();
    if (!validate && !rawUrl.startsWith('data:')) {
      throw Object.assign(new Error('Each image entry must specify an inline `data:image/...` `url`'), {
        code: 'UNSUPPORTED_IMAGE_URL',
      });
    }
    const url = validate ? decodeImageDataUrl(rawUrl).url : rawUrl;
    parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
  }
  return parts;
}

export function loadInlineOnlyDocumentParts(documents, { validate = true } = {}) {
  if (documents === undefined) return [];
  if (!Array.isArray(documents)) {
    throw Object.assign(new Error('`documents` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (documents.length > MAX_MCP_TOOL_IMAGES) {
    throw Object.assign(new Error(`Too many documents (max ${MAX_MCP_TOOL_IMAGES})`), { code: 'IMAGE_COUNT_EXCEEDED' });
  }
  const parts = [];
  for (const item of documents) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw Object.assign(new Error('Each document entry must be an object with `url`'), { code: 'INVALID_ARGUMENTS' });
    }
    if (item.path !== undefined) {
      throw Object.assign(
        new Error('Local filesystem `documents[].path` is disabled on HTTP /mcp; pass inline `data:application/pdf;base64,...` in `url` instead.'),
        { code: 'LOCAL_DOCUMENT_PATH_DISABLED' },
      );
    }
    if (typeof item.url !== 'string' || !item.url.trim()) {
      throw Object.assign(new Error('Each document entry must specify an inline `data:application/pdf;base64,...` `url`'), {
        code: 'INVALID_ARGUMENTS',
      });
    }
    const rawUrl = item.url.trim();
    if (!validate && !rawUrl.startsWith('data:')) {
      throw Object.assign(new Error('Each document entry must specify an inline `data:application/pdf;base64,...` `url`'), {
        code: 'UNSUPPORTED_DOCUMENT_URL',
      });
    }
    const url = validate ? decodeDocumentDataUrl(rawUrl).url : rawUrl;
    parts.push({ type: 'file', file: { file_data: url } });
  }
  return parts;
}

export function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

export function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function createMcpDispatcher({ toolHandlers, name = 'gemini-app2api', version = '1.0.0' } = {}) {
  const hasDynamicTools = typeof toolHandlers?.getTools === 'function';
  if (
    !toolHandlers ||
    typeof toolHandlers.callTool !== 'function' ||
    (!hasDynamicTools && !Array.isArray(toolHandlers.tools))
  ) {
    throw new TypeError('toolHandlers with tools[] (or getTools()) and callTool() is required');
  }

  const resolveTools = () => {
    const raw = hasDynamicTools ? toolHandlers.getTools() : toolHandlers.tools;
    return Array.isArray(raw) ? raw : [];
  };
  const supportsToolsListChanged = typeof toolHandlers?.onToolsChanged === 'function';

  const inflight = new Map();
  let clientSupportsMcpApps = false;

  function detectMcpAppsCapability(params) {
    const caps = params?.capabilities;
    if (!caps || typeof caps !== 'object') return false;
    const ext = caps.extensions && typeof caps.extensions === 'object' ? caps.extensions : null;
    const exp = caps.experimental && typeof caps.experimental === 'object' ? caps.experimental : null;
    return Boolean(
      (ext && Object.hasOwn(ext, 'io.modelcontextprotocol/ui') && ext['io.modelcontextprotocol/ui']) ||
      (exp && Object.hasOwn(exp, 'io.modelcontextprotocol/ui') && exp['io.modelcontextprotocol/ui']) ||
      (ext && Object.hasOwn(ext, 'com.google.antigravity/ui') && ext['com.google.antigravity/ui']) ||
      (exp && Object.hasOwn(exp, 'com.google.antigravity/ui') && exp['com.google.antigravity/ui']),
    );
  }

  function isAppOnlyTool(tool) {
    const vis = tool?._meta?.ui?.visibility;
    return Array.isArray(vis) && vis.length > 0 && !vis.includes('model') && vis.includes('app');
  }

  async function handleMessage(message, { signal: outerSignal } = {}) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return jsonRpcError(null, -32600, 'Invalid Request');
    }
    const hasId = Object.hasOwn(message, 'id') && message.id !== undefined;
    const id = hasId ? message.id : null;
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method) {
      return jsonRpcError(hasId ? id : null, -32600, 'Invalid Request');
    }

    const { method, params } = message;

    if (method === 'notifications/initialized') return null;
    if (method === 'notifications/cancelled') {
      const targetId = params?.requestId;
      if (targetId !== undefined && inflight.has(targetId)) {
        try {
          inflight.get(targetId).abort(new Error(params?.reason || 'Cancelled by client'));
        } catch {}
      }
      return null;
    }
    if (!hasId) return null;

    const hasResources =
      Array.isArray(toolHandlers?.resources) &&
      toolHandlers.resources.length > 0 &&
      typeof toolHandlers?.readResource === 'function';

    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
      const protocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : DEFAULT_MCP_PROTOCOL_VERSION;
      clientSupportsMcpApps = detectMcpAppsCapability(params);
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: supportsToolsListChanged ? { listChanged: true } : {},
          ...(hasResources ? { resources: {} } : {}),
        },
        serverInfo: { name, version },
      });
    }

    if (method === 'ping') return jsonRpcResult(id, {});
    if (method === 'tools/list') {
      const list = resolveTools().filter((tool) => clientSupportsMcpApps || !isAppOnlyTool(tool));
      return jsonRpcResult(id, { tools: list });
    }

    if (hasResources && method === 'resources/list') {
      return jsonRpcResult(id, { resources: toolHandlers.resources });
    }

    if (hasResources && method === 'resources/read') {
      const uri = typeof params?.uri === 'string' ? params.uri : '';
      if (!uri) return jsonRpcError(id, -32602, 'Invalid params: resource `uri` is required');
      try {
        const result = await toolHandlers.readResource(uri);
        if (!result) return jsonRpcError(id, -32002, `Resource not found: ${uri}`);
        return jsonRpcResult(id, result);
      } catch (err) {
        return jsonRpcError(id, -32002, err?.message || `Resource not found: ${uri}`);
      }
    }

    if (method === 'tools/call') {
      const toolName = typeof params?.name === 'string' ? params.name : '';
      if (!toolName) return jsonRpcError(id, -32602, 'Invalid params: tool `name` is required');
      const toolDef = resolveTools().find((t) => t.name === toolName) ?? null;
      if (toolDef && isAppOnlyTool(toolDef) && !clientSupportsMcpApps) {
        return jsonRpcResult(id, {
          isError: true,
          content: [{ type: 'text', text: `Tool \`${toolName}\` is only available from an interactive MCP App UI.` }],
        });
      }
      const toolArgs = params?.arguments === undefined ? {} : params.arguments;
      if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
        return jsonRpcError(id, -32602, 'Invalid params: `arguments` must be an object');
      }
      const controller = new AbortController();
      const onOuterAbort = () => controller.abort(outerSignal.reason);
      if (outerSignal) {
        if (outerSignal.aborted) controller.abort(outerSignal.reason);
        else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      }
      inflight.set(id, controller);
      try {
        const result = await toolHandlers.callTool(toolName, toolArgs, {
          signal: controller.signal,
          clientSupportsMcpApps,
        });
        if (controller.signal.aborted) return null;
        return jsonRpcResult(id, result);
      } catch (err) {
        if (controller.signal.aborted) return null;
        return jsonRpcResult(id, {
          isError: true,
          content: [{ type: 'text', text: err?.message || 'Tool execution failed' }],
        });
      } finally {
        if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
        inflight.delete(id);
      }
    }

    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  function cancelAll() {
    for (const controller of inflight.values()) {
      try {
        controller.abort(new Error('Server shutting down'));
      } catch {}
    }
    inflight.clear();
  }

  return { name, version, handleMessage, cancelAll };
}

/** In-memory HTTP response sink so Gateway POST /mcp can invoke execute() directly with zero loopback hops. */
export function createCaptureResponse() {
  const res = new EventEmitter();
  const headers = new Map();
  const chunks = [];
  res.statusCode = 200;
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writableNeedDrain = false;
  res.setHeader = (k, v) => { headers.set(String(k).toLowerCase(), v); };
  res.getHeader = (k) => headers.get(String(k).toLowerCase());
  res.writeHead = (code, hdrs = {}) => {
    res.statusCode = code;
    res.headersSent = true;
    for (const [k, v] of Object.entries(hdrs)) headers.set(String(k).toLowerCase(), v);
    return res;
  };
  res.write = (chunk) => {
    if (res.destroyed || res.writableEnded) return false;
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
    return true;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) res.write(chunk);
    res.headersSent = true;
    res.writableEnded = true;
    res.emit('finish');
    return res;
  };
  res.destroy = () => {
    res.destroyed = true;
    res.emit('close');
    return res;
  };
  res.bodyText = () => Buffer.concat(chunks).toString('utf8');
  return res;
}

const TIER_SORT_ORDER = Object.freeze({
  ultra_neon: 0,
  ultra: 1,
  pro: 2,
  plus: 3,
  free: 4,
  unknown: 5,
});

function tierSortRank(tier) {
  return Object.hasOwn(TIER_SORT_ORDER, tier) ? TIER_SORT_ORDER[tier] : 99;
}

function normalizeQuotaWindowKey(rawLabel) {
  return typeof rawLabel === 'string'
    ? rawLabel.normalize('NFKC').trim().toLowerCase().replace(/[\s_-]+/g, ' ')
    : '';
}

function classifyPublicQuotaWindow(rawLabel, unknownIndex) {
  const key = normalizeQuotaWindowKey(rawLabel);
  if (key === 'current usage') return { key: 'current usage', label: 'Current usage', isUnknown: false };
  if (key === 'weekly limit') return { key: 'weekly limit', label: 'Weekly limit', isUnknown: false };
  return {
    key: `usage window ${unknownIndex}`,
    label: `Usage window ${unknownIndex}`,
    isUnknown: true,
  };
}

function remainingPercentFromUsageRow(row) {
  const pct = row?.providerPercent;
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  if (row?.percentMeaning === 'remaining') return Math.max(0, Math.min(100, pct));
  if (row?.percentMeaning === 'used') return Math.max(0, Math.min(100, 100 - pct));
  return null;
}

function isDisabledPoolAccount(acc) {
  return (
    acc?.enabled === false ||
    (typeof acc?.status === 'string' && acc.status.trim().toLowerCase() === 'disabled')
  );
}

/** Sanitized structured per-tier pool quota summary for Gateway POST /mcp.
 * Excludes disabled accounts so their headcount and stale quota snapshots do
 * not pollute active pool totals or per-tier averages. Never blends different
 * subscription tiers into one average, and never exposes emails, labels,
 * tokens, or account IDs.
 */
export function buildGatewayPoolQuotaSummary({ overviewData, accountsList = [], routableModels = null } = {}) {
  const avail = overviewData?.availability || {};
  const enabledAccounts = (Array.isArray(accountsList) ? accountsList : []).filter(
    (acc) => acc && typeof acc === 'object' && !isDisabledPoolAccount(acc),
  );
  const tierGroups = new Map();
  let snapshotCount = 0;

  for (const acc of enabledAccounts) {
    const rawTier = typeof acc?.subscription?.tier === 'string' && acc.subscription.tier.trim()
      ? acc.subscription.tier.trim().toLowerCase()
      : 'unknown';
    let group = tierGroups.get(rawTier);
    if (!group) {
      group = {
        tier: rawTier,
        accountCount: 0,
        snapshotCount: 0,
        windowsByKey: new Map(),
        remainingSum: 0,
        remainingCount: 0,
        remainingMin: null,
      };
      tierGroups.set(rawTier, group);
    }
    group.accountCount += 1;

    const q = acc?.quota;
    const pct = q?.remainingPercent;
    const usageRows = Array.isArray(q?.usageRows) ? q.usageRows : [];
    const hasRows = usageRows.length > 0;
    const hasBudgets = Array.isArray(q?.budgets) && q.budgets.length > 0;
    const hasNumericRemaining = typeof pct === 'number' && Number.isFinite(pct) && pct >= 0 && pct <= 100;
    const hasOfficialSnapshot = Boolean(q && (hasNumericRemaining || hasRows || hasBudgets || q.source === 'official'));
    if (hasOfficialSnapshot) {
      snapshotCount += 1;
      group.snapshotCount += 1;
    }

    if (hasRows) {
      const seenWindowKeysForAccount = new Set();
      let unknownWindowIdx = 0;
      for (const row of sortQuotaUsageRows(usageRows)) {
        const rem = remainingPercentFromUsageRow(row);
        if (rem === null) continue;
        const classified = classifyPublicQuotaWindow(row?.label, unknownWindowIdx + 1);
        if (classified.isUnknown) unknownWindowIdx += 1;
        const { key, label } = classified;
        if (seenWindowKeysForAccount.has(key)) continue;
        seenWindowKeysForAccount.add(key);
        let win = group.windowsByKey.get(key);
        if (!win) {
          win = { label, sum: 0, count: 0, min: rem, max: rem };
          group.windowsByKey.set(key, win);
        }
        win.sum += rem;
        win.count += 1;
        if (rem < win.min) win.min = rem;
        if (rem > win.max) win.max = rem;
      }
    }

    if (hasNumericRemaining) {
      const clamped = Math.max(0, Math.min(100, pct));
      group.remainingSum += clamped;
      group.remainingCount += 1;
      group.remainingMin = group.remainingMin === null ? clamped : Math.min(group.remainingMin, clamped);
    }
  }

  const tiers = [...tierGroups.values()]
    .sort((a, b) => (tierSortRank(a.tier) - tierSortRank(b.tier)) || a.tier.localeCompare(b.tier))
    .map((group) => {
      const rawWindows = [...group.windowsByKey.values()].map((win) => {
        const avg = Math.max(0, Math.min(100, Math.round(win.sum / win.count)));
        const min = Math.max(0, Math.min(avg, Math.round(win.min)));
        const max = Math.max(avg, Math.min(100, Math.round(win.max)));
        return {
          label: win.label,
          accountCount: win.count,
          avgRemainingPercent: avg,
          minRemainingPercent: min,
          maxRemainingPercent: max,
        };
      });
      const windows = sortQuotaUsageRows(rawWindows).slice(0, 16);
      const remAvg = group.remainingCount > 0 ? Math.max(0, Math.min(100, Math.round(group.remainingSum / group.remainingCount))) : null;
      const remMin = group.remainingCount > 0 && group.remainingMin !== null
        ? Math.max(0, Math.min(remAvg, Math.round(group.remainingMin)))
        : null;
      return {
        tier: group.tier,
        accountCount: group.accountCount,
        snapshotCount: group.snapshotCount,
        windows,
        remainingPercentAvg: remAvg,
        remainingPercentMin: remMin,
        remainingPercentCount: group.remainingCount,
      };
    });

  const normalizedRoutableModels = Array.isArray(routableModels)
    ? [...new Set(routableModels.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))]
    : null;

  return {
    version: typeof overviewData?.version === 'string' && overviewData.version ? overviewData.version : 'unknown',
    ready: Boolean(overviewData?.ready),
    eligibleAccounts: Number.isFinite(avail.eligibleAccounts) ? avail.eligibleAccounts : 0,
    totalAccounts: enabledAccounts.length,
    verifiedAccounts: Number.isFinite(avail.verifiedAccounts) ? avail.verifiedAccounts : 0,
    snapshotCount,
    tiers,
    ...(normalizedRoutableModels !== null ? { routableModels: normalizedRoutableModels } : {}),
  };
}

/** Format an already-built sanitized pool summary into human-readable text. */
export function formatGatewayPoolQuotaText(summary) {
  const lines = [
    `Gemini App2API Pool Status (v${summary.version})`,
    `- Ready: ${summary.ready ? 'yes' : 'no'}`,
    `- Eligible accounts: ${summary.eligibleAccounts} / ${summary.totalAccounts} total (${summary.verifiedAccounts} verified)`,
  ];
  if (summary.tiers.length) {
    lines.push(`- Subscription tiers: ${summary.tiers.map((t) => `${t.tier}: ${t.accountCount}`).join(', ')}`);
  }
  if (summary.snapshotCount > 0) {
    lines.push(`- Saved quota snapshots: ${summary.snapshotCount} account(s) recorded`);
    for (const t of summary.tiers) {
      if (t.windows.length > 0) {
        const winParts = t.windows.map((w) => {
          const cov = w.accountCount < t.accountCount ? ` [${w.accountCount}/${t.accountCount}]` : '';
          return w.accountCount > 1
            ? `${w.label}${cov} avg ${w.avgRemainingPercent}% (min ${w.minRemainingPercent}%)`
            : `${w.label}${cov} ${w.avgRemainingPercent}% left`;
        });
        const tierCov = t.snapshotCount < t.accountCount ? `${t.snapshotCount}/${t.accountCount} acc` : `${t.snapshotCount} acc`;
        lines.push(`- Quota [${t.tier}] (${tierCov}): ${winParts.join(', ')}`);
      } else if (
        t.remainingPercentCount > 0 &&
        typeof t.remainingPercentAvg === 'number' &&
        Number.isFinite(t.remainingPercentAvg)
      ) {
        const tierCov = t.remainingPercentCount < t.accountCount ? `${t.remainingPercentCount}/${t.accountCount} acc` : `${t.remainingPercentCount} acc`;
        const remMin = typeof t.remainingPercentMin === 'number' && Number.isFinite(t.remainingPercentMin)
          ? t.remainingPercentMin
          : t.remainingPercentAvg;
        const remPart = t.remainingPercentCount > 1
          ? `avg ${t.remainingPercentAvg}% (min ${remMin}%)`
          : `${t.remainingPercentAvg}% left`;
        lines.push(`- Quota [${t.tier}] (${tierCov}): ${remPart}`);
      }
    }
  } else {
    lines.push('- Saved quota snapshots: none recorded yet (refresh in /admin Accounts to fetch live Google usage)');
  }
  return lines.join('\n');
}

/** Sanitized pool-level quota summary text for Gateway POST /mcp (per-tier breakdown, never blending tiers). */
export function formatGatewayPoolQuotaSummary({ overviewData, accountsList = [] } = {}) {
  return formatGatewayPoolQuotaText(buildGatewayPoolQuotaSummary({ overviewData, accountsList }));
}
