import { MODEL_SPECS, REASONING_EFFORT_LEVELS, canonicalModel, ignoresThinkingInput, isNativeYoutubeModeAllowed, isSynchronousThinkingLevel, extractPublicYouTubeVideoId } from '../openai-contract.mjs';
import {
  AUDIO_MIME_FORMATS,
  SUPPORTED_DOCUMENT_MIMES,
  VIDEO_MIME_ALIASES,
  decodeAudioInput,
  decodeDocumentDataUrl,
  decodeImageDataUrl,
  decodeVideoDataUrl,
} from '../image-input.mjs';
import { MAX_IMAGE_GEN_REFERENCE_IMAGES, normalizeImageGenerationRequest } from './native-image-generation.mjs';
import { normalizeMusicGenerationRequest } from './native-music-generation.mjs';
import {
  MAX_VIDEO_GEN_REFERENCE_IMAGES,
  MAX_VIDEO_GEN_REFERENCE_VIDEOS,
  normalizeVideoGenerationRequest,
} from './native-video-generation.mjs';
import { MAX_MCP_TOOL_IMAGES } from './mcp-tools-schema.mjs';

export const MCP_THINKING_LEVEL_MAP = Object.freeze({
  off: 0,
  ...REASONING_EFFORT_LEVELS,
});

export function normalizeMcpThinkingLevel(raw) {
  if (raw === undefined || raw === null) return 2;
  if (typeof raw === 'number' && isSynchronousThinkingLevel(raw)) return raw;
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (Object.hasOwn(MCP_THINKING_LEVEL_MAP, key)) return MCP_THINKING_LEVEL_MAP[key];
  }
  throw Object.assign(
    new Error('Invalid `thinking_level`: expected 0, 1, 2, 4 or one of off, none, minimal, low, medium, high, xhigh'),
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

export function normalizeAskGeminiArgs(args, { allowedModels = Object.keys(MODEL_SPECS), loadFiles, loadImages, loadDocuments, deferInlineDecode = false, deferThinking = false } = {}) {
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
  const totalDeclared =
    (Array.isArray(args.files) ? args.files.length : 0) +
    (Array.isArray(args.images) ? args.images.length : 0) +
    (Array.isArray(args.documents) ? args.documents.length : 0);
  if (totalDeclared > MAX_MCP_TOOL_IMAGES) {
    throw Object.assign(
      new Error(`Too many attachments (max ${MAX_MCP_TOOL_IMAGES} combined files, images, and documents)`),
      { code: 'IMAGE_COUNT_EXCEEDED' },
    );
  }
  const fileParts = loadFiles ? loadFiles(args.files) : loadInlineOnlyFileParts(args.files, { validate: !deferInlineDecode });
  const imageParts = loadImages ? loadImages(args.images) : loadInlineOnlyImageParts(args.images, { validate: !deferInlineDecode });
  const documentParts = loadDocuments ? loadDocuments(args.documents) : loadInlineOnlyDocumentParts(args.documents, { validate: !deferInlineDecode });
  const attachments = [...fileParts, ...imageParts, ...documentParts];
  if (attachments.length > MAX_MCP_TOOL_IMAGES) {
    throw Object.assign(
      new Error(`Too many attachments (max ${MAX_MCP_TOOL_IMAGES} combined files, images, and documents)`),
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
    maxReferenceVideos = MAX_VIDEO_GEN_REFERENCE_VIDEOS,
    maxTotalAttachments = undefined,
    defaultModel = 'veo',
    loadReferenceImages,
    loadReferenceVideos,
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
  const effectiveMaxRefVideos =
    Number.isSafeInteger(maxReferenceVideos) && maxReferenceVideos > 0
      ? Math.min(maxReferenceVideos, MAX_VIDEO_GEN_REFERENCE_VIDEOS)
      : MAX_VIDEO_GEN_REFERENCE_VIDEOS;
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
  if (nativeBody.videos !== undefined) {
    if (!Array.isArray(nativeBody.videos)) {
      throw Object.assign(new Error('`videos` must be an array'), { code: 'INVALID_ARGUMENTS' });
    }
    if (nativeBody.videos.length > effectiveMaxRefVideos) {
      throw Object.assign(
        new Error(`Too many reference videos (max ${effectiveMaxRefVideos})`),
        { code: 'VIDEO_COUNT_EXCEEDED' },
      );
    }
    nativeBody.videos = loadReferenceVideos
      ? loadReferenceVideos(nativeBody.videos)
      : loadInlineOnlyVideoParts(nativeBody.videos, { validate: false });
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
    maxReferenceVideos: effectiveMaxRefVideos,
    ...(maxTotalAttachments !== undefined ? { maxTotalAttachments } : {}),
    ...(maxPromptBytes !== undefined ? { maxPromptBytes } : {}),
  });
  return { ...normalized, outputPath, thumbnailOutputPath };
}

export function loadInlineOnlyVideoParts(videos, { validate = true } = {}) {
  if (videos === undefined) return [];
  if (!Array.isArray(videos)) {
    throw Object.assign(new Error('`videos` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (videos.length > MAX_VIDEO_GEN_REFERENCE_VIDEOS) {
    throw Object.assign(new Error(`Too many reference videos (max ${MAX_VIDEO_GEN_REFERENCE_VIDEOS})`), {
      code: 'VIDEO_COUNT_EXCEEDED',
    });
  }
  const urls = [];
  for (const item of videos) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw Object.assign(new Error('Each video entry must be an object with `url`'), { code: 'INVALID_ARGUMENTS' });
    }
    if (item.path !== undefined) {
      throw Object.assign(
        new Error('Local filesystem `videos[].path` is disabled on HTTP /mcp; pass inline `data:video/...` in `url` instead.'),
        { code: 'LOCAL_VIDEO_PATH_DISABLED' },
      );
    }
    if (typeof item.url !== 'string' || !item.url.trim()) {
      throw Object.assign(new Error('Each video entry must specify an inline `data:video/...` `url`'), {
        code: 'INVALID_ARGUMENTS',
      });
    }
    const rawUrl = item.url.trim();
    if (!validate && !rawUrl.startsWith('data:')) {
      throw Object.assign(new Error('Each video entry must specify an inline `data:video/...` `url`'), {
        code: 'UNSUPPORTED_VIDEO_URL',
      });
    }
    urls.push(validate ? decodeVideoDataUrl(rawUrl).url : rawUrl);
  }
  return urls;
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
        new Error('Local filesystem `documents[].path` is disabled on HTTP /mcp; pass inline `data:<mime>;base64,...` (PDF, Office OOXML, or UTF-8 text) in `url` instead.'),
        { code: 'LOCAL_DOCUMENT_PATH_DISABLED' },
      );
    }
    if (typeof item.url !== 'string' || !item.url.trim()) {
      throw Object.assign(new Error('Each document entry must specify an inline `data:<mime>;base64,...` `url`'), {
        code: 'INVALID_ARGUMENTS',
      });
    }
    const rawUrl = item.url.trim();
    if (!validate && !rawUrl.startsWith('data:')) {
      throw Object.assign(new Error('Each document entry must specify an inline `data:<mime>;base64,...` `url`'), {
        code: 'UNSUPPORTED_DOCUMENT_URL',
      });
    }
    const url = validate ? decodeDocumentDataUrl(rawUrl).url : rawUrl;
    parts.push({ type: 'file', file: { file_data: url } });
  }
  return parts;
}

const INLINE_DOC_MIME_SET = new Set(SUPPORTED_DOCUMENT_MIMES);
const INLINE_AUDIO_MIME_ALIASES = Object.freeze({
  ...AUDIO_MIME_FORMATS,
  'audio/mp3': 'mp3',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/opus': 'opus',
  'audio/x-flac': 'flac',
});

export function parseInlineFileDataUrl(rawUrl, { validate = true, decodedCache } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('data:')) {
    throw Object.assign(new Error('Each file entry must specify an inline `data:<mime>;base64,...` `url`'), {
      code: 'UNSUPPORTED_MEDIA_FORMAT',
    });
  }
  const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(rawUrl);
  if (!match) {
    throw Object.assign(new Error('Invalid inline `data:<mime>;base64,...` file URL'), {
      code: 'INVALID_MEDIA_BYTES',
    });
  }
  const mime = match[1].toLowerCase();
  const b64 = match[2];
  if (mime === 'application/zip' || mime === 'application/x-zip-compressed') {
    throw Object.assign(
      new Error('ZIP archives are not unpacked server-side; extract the needed files and pass them in `files`.'),
      { code: 'UNSUPPORTED_MEDIA_FORMAT' },
    );
  }
  if (mime.startsWith('image/')) {
    const decoded = validate ? decodeImageDataUrl(rawUrl) : null;
    const url = decoded
      ? (decodedCache ? decodedCache.decodeDataUrl(decoded.url).url : decoded.url)
      : rawUrl;
    return { part: { type: 'image_url', image_url: { url, detail: 'auto' } }, bytes: decoded?.data.length ?? 0 };
  }
  if (Object.hasOwn(VIDEO_MIME_ALIASES, mime)) {
    const decoded = validate ? decodeVideoDataUrl(rawUrl, decodedCache) : null;
    return { part: { type: 'video_url', video_url: { url: decoded ? decoded.url : rawUrl } }, bytes: decoded?.data.length ?? 0 };
  }
  if (Object.hasOwn(INLINE_AUDIO_MIME_ALIASES, mime)) {
    const format = INLINE_AUDIO_MIME_ALIASES[mime];
    const decoded = validate ? decodeAudioInput({ data: b64, format }, decodedCache) : null;
    return { part: { type: 'input_audio', input_audio: { data: b64, format } }, bytes: decoded?.data.length ?? 0 };
  }
  if (INLINE_DOC_MIME_SET.has(mime)) {
    const decoded = validate ? decodeDocumentDataUrl(rawUrl, decodedCache) : null;
    return { part: { type: 'file', file: { file_data: decoded ? decoded.url : rawUrl } }, bytes: decoded?.data.length ?? 0 };
  }
  throw Object.assign(new Error(`Unsupported file MIME type: ${mime}`), { code: 'UNSUPPORTED_MEDIA_FORMAT' });
}

export function loadInlineOnlyFileParts(files, { validate = true } = {}) {
  if (files === undefined) return [];
  if (!Array.isArray(files)) {
    throw Object.assign(new Error('`files` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (files.length > MAX_MCP_TOOL_IMAGES) {
    throw Object.assign(new Error(`Too many files (max ${MAX_MCP_TOOL_IMAGES})`), { code: 'IMAGE_COUNT_EXCEEDED' });
  }
  const parts = [];
  for (const item of files) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw Object.assign(new Error('Each file entry must be an object with `url`'), { code: 'INVALID_ARGUMENTS' });
    }
    if (item.path !== undefined) {
      throw Object.assign(
        new Error('Local filesystem `files[].path` is disabled on HTTP /mcp; pass inline `data:<mime>;base64,...` in `url` instead.'),
        { code: 'LOCAL_FILE_PATH_DISABLED' },
      );
    }
    if (typeof item.url !== 'string' || !item.url.trim()) {
      throw Object.assign(new Error('Each file entry must specify an inline `data:<mime>;base64,...` `url`'), {
        code: 'INVALID_ARGUMENTS',
      });
    }
    parts.push(parseInlineFileDataUrl(item.url.trim(), { validate }).part);
  }
  return parts;
}
