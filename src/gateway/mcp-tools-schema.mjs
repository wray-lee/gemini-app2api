import {
  MODEL_SPECS,
  NATIVE_YOUTUBE_THINKING_LEVELS,
  REASONING_EFFORT_LEVELS,
  SYNCHRONOUS_THINKING_LEVELS,
} from '../openai-contract.mjs';
import {
  IMAGE_GEN_ASPECT_RATIOS,
  IMAGE_GEN_QUALITY_INPUTS,
  MAX_IMAGE_GEN_REFERENCE_IMAGES,
} from './native-image-generation.mjs';
import { MUSIC_GEN_FORMATS } from './native-music-generation.mjs';
import {
  MAX_VIDEO_GEN_REFERENCE_IMAGES,
  MAX_VIDEO_GEN_REFERENCE_VIDEOS,
  VIDEO_GEN_ASPECT_RATIOS,
  VIDEO_GEN_FORMATS,
} from './native-video-generation.mjs';

export const MAX_MCP_TOOL_IMAGES = 16;

const ASK_THINKING_STRINGS = Object.freeze(['off', ...Object.keys(REASONING_EFFORT_LEVELS)]);
const YOUTUBE_THINKING_LEVELS = Object.freeze(
  [...new Set(Object.values(NATIVE_YOUTUBE_THINKING_LEVELS).flat())].sort((a, b) => a - b),
);
const YOUTUBE_THINKING_STRINGS = Object.freeze(
  ASK_THINKING_STRINGS.filter((key) => {
    const level = key === 'off' ? 0 : REASONING_EFFORT_LEVELS[key];
    return YOUTUBE_THINKING_LEVELS.includes(level);
  }),
);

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

  const videoItemProperties = {
    url: {
      type: 'string',
      description: 'data:video/(mp4|webm|quicktime|mpeg);base64,... URL.',
    },
    ...(allowLocalImagePaths
      ? {
          path: {
            type: 'string',
            description: 'Local MP4/WebM/MOV/MPEG path (max 20 MiB).',
          },
        }
      : {}),
  };

  const documentItemProperties = {
    url: {
      type: 'string',
      description: 'data:(application/pdf|Office OOXML|text/*);base64,... URL.',
    },
    ...(allowLocalImagePaths
      ? {
          path: {
            type: 'string',
            description: 'Local PDF, Office (.docx/.xlsx/.pptx), or UTF-8 text/code file path (max 20 MiB).',
          },
        }
      : {}),
  };

  const fileItemProperties = {
    url: {
      type: 'string',
      description: 'data:<mime>;base64,... URL (image, PDF/Office/UTF-8 document, audio, or video).',
    },
    ...(allowLocalImagePaths
      ? {
          path: {
            type: 'string',
            description: 'Local file path: image, PDF, Office (.docx/.xlsx/.pptx), UTF-8 text/code, audio, or video (max 20 MiB).',
          },
        }
      : {}),
  };

  return Object.freeze([
    {
      name: 'ask_gemini',
      description: 'Ask Gemini (256k Neon/Carbon/Helium; 128k Flash Lite or Auto) for review, long-context, image, PDF, Office (.docx/.xlsx/.pptx), text, audio, or video analysis.',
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
              { type: 'integer', enum: [...SYNCHRONOUS_THINKING_LEVELS] },
              { type: 'string', enum: [...ASK_THINKING_STRINGS] },
            ],
            description: 'Thinking depth: 0/off/minimal, 1/low, 4/medium, 2/high/xhigh (default: 2). Ignored by models without a thinking control (gemini-auto).',
          },
          files: {
            type: 'array',
            maxItems: MAX_MCP_TOOL_IMAGES,
            description: allowLocalImagePaths
              ? 'Optional unified attachments: images, PDF, Office (.docx/.xlsx/.pptx), UTF-8 text/code, audio, or video via local path or data: URL (max 16 combined with images/documents).'
              : 'Optional unified inline data:<mime>;base64,... attachments: images, PDF, Office (.docx/.xlsx/.pptx), UTF-8 text/code, audio, or video (max 16 combined with images/documents).',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: fileItemProperties,
            },
          },
          images: {
            type: 'array',
            maxItems: MAX_MCP_TOOL_IMAGES,
            description: allowLocalImagePaths
              ? 'Optional PNG/JPEG/WebP/GIF files or data URLs (max 16 combined with files/documents).'
              : 'Optional inline data:image/... URLs (max 16 combined with files/documents).',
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
              ? 'Optional PDF, Office (.docx/.xlsx/.pptx), or UTF-8 text/code files or data: URLs (max 16 combined with files/images).'
              : 'Optional inline data:(application/pdf|Office OOXML|text/*);base64,... URLs (max 16 combined with files/images).',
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
                    { type: 'integer', enum: [...YOUTUBE_THINKING_LEVELS] },
                    { type: 'string', enum: [...YOUTUBE_THINKING_STRINGS] },
                  ],
                  description: '0..2 or off/none/minimal/low/high/xhigh on gemini-helium (default: 1); 2 or high/xhigh only on gemini-neon.',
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
        ? `Generate a 16:9/9:16 MP4 video or animated GIF via Veo / Omni 1.2 (optional up to ${MAX_VIDEO_GEN_REFERENCE_IMAGES} reference images + ${MAX_VIDEO_GEN_REFERENCE_VIDEOS} reference video; AI Plus/Pro/Ultra; non-temporary chat with best-effort cleanup).`
        : `Generate a 16:9/9:16 MP4 video or animated GIF via Veo / Omni 1.2 (optional up to ${MAX_VIDEO_GEN_REFERENCE_IMAGES} reference images + ${MAX_VIDEO_GEN_REFERENCE_VIDEOS} reference video; AI Plus/Pro/Ultra; non-temporary chat with best-effort cleanup; HTTP /mcp 5.5 MiB inline cap).`,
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
          videos: {
            type: 'array',
            maxItems: MAX_VIDEO_GEN_REFERENCE_VIDEOS,
            description: allowLocalImagePaths
              ? `Optional reference video for Omni 1.2 video-to-video conditioning (max ${MAX_VIDEO_GEN_REFERENCE_VIDEOS}).`
              : `Optional inline reference data:video/... URL for Omni 1.2 video-to-video conditioning (max ${MAX_VIDEO_GEN_REFERENCE_VIDEOS}).`,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: videoItemProperties,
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
