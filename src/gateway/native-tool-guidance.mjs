/** Shared classification and per-surface follow-up guidance for upstream
 * native-tool rejections (UNSUPPORTED_NATIVE_TOOL_REPORT / EVENT).
 */

export const UNSUPPORTED_NATIVE_TOOL_CODES = Object.freeze(
  new Set(['UNSUPPORTED_NATIVE_TOOL_REPORT', 'UNSUPPORTED_NATIVE_TOOL_EVENT']),
);

export function isUnsupportedNativeToolCode(code) {
  return typeof code === 'string' && UNSUPPORTED_NATIVE_TOOL_CODES.has(code);
}

export function isUnsupportedNativeToolError(error) {
  return isUnsupportedNativeToolCode(error?.code);
}

export function isTextChatUnsupportedNativeToolError(error) {
  return isUnsupportedNativeToolError(error) && error?.nativeToolTurn !== true;
}

export function isNonRetryableGatewayHttpError(error, status) {
  return status === 413 || error?.generationCommitted === true || isUnsupportedNativeToolError(error);
}

const TEXT_CHAT_BASE =
  'Gemini tried to run a built-in native tool (such as image, music, video, or code execution), which is disabled in text chat. Do not retry the same prompt.';
const TEXT_REPHRASE_GUIDANCE =
  'For text or code output, specify the format explicitly (e.g. a text description, SVG code, or ASCII art).';
const DEDICATED_TOOL_REJECTION_GUIDANCE =
  'Gemini returned an unexpected built-in tool operation for this dedicated tool request. This turn was stopped. Do not retry unchanged.';

const SURFACE_MEDIA_FOLLOWUP = Object.freeze({
  gateway:
    'To generate actual media, use POST /v1/images/generations, /v1/music/generations, or /v1/videos/generations.',
  direct_bridge:
    'To generate actual media, call the gemini_generate_image, gemini_generate_music, or gemini_generate_video MCP tool if available (or Antigravity\'s built-in image-generator).',
  mcp:
    'To generate actual media, call gemini_generate_image, gemini_generate_music, or gemini_generate_video.',
  cli:
    'To generate actual media, run `gemini-app image "<prompt>"`, `gemini-app music "<prompt>"`, or `gemini-app video "<prompt>"`.',
  opencode:
    'To generate actual media, configure mcp-gemini-app (gemini_generate_image / gemini_generate_music / gemini_generate_video) or run `gemini-app image "<prompt>"`.',
  pi:
    'To generate actual media, use an available media-generation tool (such as mcp-gemini-app) or run `gemini-app image "<prompt>"`.',
});

export function formatUnsupportedNativeToolGuidance(
  surface,
  { nativeToolTurn = false } = {},
) {
  if (nativeToolTurn === true) {
    return DEDICATED_TOOL_REJECTION_GUIDANCE;
  }
  const followup = SURFACE_MEDIA_FOLLOWUP[surface] || SURFACE_MEDIA_FOLLOWUP.gateway;
  return `${TEXT_CHAT_BASE} ${TEXT_REPHRASE_GUIDANCE} ${followup}`;
}
