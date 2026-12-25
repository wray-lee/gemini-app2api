/** Strict origin-allowlisted download helpers for native Gemini App (Veo) MP4 & GIF outputs. */
import {
  downloadContributionMedia,
  validateContributionDownloadUrl,
} from './contribution-media-download.mjs';
import {
  downloadGeneratedImage,
  validateGeneratedImageUrl,
} from './native-image-generation.mjs';
import {
  DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS,
  MAX_GENERATED_VIDEO_BYTES,
  ensureCommittedError,
  reject,
  sanitizeVideoFilename,
} from './native-video-contract.mjs';

export function validateGeneratedVideoUrl(rawUrl) {
  return validateContributionDownloadUrl(rawUrl, {
    errorCode: 'UNSAFE_GENERATED_VIDEO_URL',
    mediaLabel: 'video',
  });
}

export function validateGeneratedGifUrl(rawUrl) {
  try {
    return validateGeneratedImageUrl(rawUrl, { allowGgPath: true });
  } catch (err) {
    reject(
      'UNSAFE_GENERATED_VIDEO_URL',
      err?.publicMessage || 'Generated GIF URL failed strict Google origin allowlist validation.',
      502,
      { generationCommitted: true },
    );
  }
}

export async function downloadGeneratedGif(
  rawUrl,
  accessToken,
  {
    signal,
    timeoutMs = DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS,
    maxBytes = MAX_GENERATED_VIDEO_BYTES,
    fetchImpl = fetch,
    downloadImage = downloadGeneratedImage,
    filename,
    clientType = null,
  } = {},
) {
  const boundedMaxBytes = Math.max(1, Math.min(maxBytes, MAX_GENERATED_VIDEO_BYTES));
  const validatedUrl = validateGeneratedGifUrl(rawUrl);
  let downloaded;
  try {
    downloaded = await downloadImage(validatedUrl, accessToken, {
      signal,
      timeoutMs,
      maxBytes: boundedMaxBytes,
      allowGgPath: true,
      fetchImpl,
      ...(Number.isSafeInteger(clientType) && clientType >= 0 && clientType <= 255 ? { clientType } : {}),
    });
  } catch (err) {
    if (err?.code === 'GENERATED_IMAGE_DOWNLOAD_AUTH') {
      reject('GENERATED_VIDEO_DOWNLOAD_AUTH', 'Google rejected OAuth authorization while downloading the generated GIF.', 502, {
        generationCommitted: true,
      });
    }
    if (err?.code === 'GENERATED_IMAGE_DOWNLOAD_TIMEOUT') {
      reject('GENERATED_VIDEO_DOWNLOAD_TIMEOUT', 'Timed out downloading generated GIF from Google.', 504, {
        generationCommitted: true,
      });
    }
    if (err?.code === 'GENERATED_IMAGE_TOO_LARGE') {
      reject('GENERATED_VIDEO_TOO_LARGE', err?.publicMessage || `Generated GIF exceeds the ${boundedMaxBytes}-byte safety limit.`, 502, {
        generationCommitted: true,
      });
    }
    if (err?.code === 'UNSUPPORTED_IMAGE_FORMAT') {
      reject('UNSUPPORTED_VIDEO_FORMAT', err?.publicMessage || 'Downloaded generated GIF failed GIF87a/GIF89a validation.', 502, {
        generationCommitted: true,
      });
    }
    if (err?.code === 'UNSAFE_GENERATED_IMAGE_URL') {
      reject('UNSAFE_GENERATED_VIDEO_URL', err?.publicMessage || 'Generated GIF URL failed origin validation.', 502, {
        generationCommitted: true,
      });
    }
    if (err?.code === 'REQUEST_CANCELLED' || err?.code === 'NATIVE_CREDENTIAL_REQUIRED') {
      throw ensureCommittedError(err);
    }
    reject('GENERATED_VIDEO_DOWNLOAD_FAILED', err?.publicMessage || 'Failed to download generated GIF from Google.', 502, {
      generationCommitted: true,
    });
  }
  if (downloaded.mimeType !== 'image/gif') {
    reject('UNSUPPORTED_VIDEO_FORMAT', `Expected image/gif from upstream GIF generation, got ${downloaded.mimeType || 'unknown'}.`, 502, {
      generationCommitted: true,
    });
  }
  return {
    data: downloaded.data,
    mimeType: 'image/gif',
    filename: sanitizeVideoFilename(filename || 'animated_image.gif', 'gif'),
    ...(Number.isSafeInteger(downloaded.width) && downloaded.width > 0 ? { width: downloaded.width } : {}),
    ...(Number.isSafeInteger(downloaded.height) && downloaded.height > 0 ? { height: downloaded.height } : {}),
  };
}

export async function downloadGeneratedVideo(
  rawUrl,
  accessToken,
  {
    signal,
    timeoutMs = DEFAULT_GENERATED_VIDEO_DOWNLOAD_TIMEOUT_MS,
    maxBytes = MAX_GENERATED_VIDEO_BYTES,
    fetchImpl = fetch,
  } = {},
) {
  const boundedMaxBytes = Math.max(1, Math.min(maxBytes, MAX_GENERATED_VIDEO_BYTES));
  const { data, mimeType, targetUrl } = await downloadContributionMedia(rawUrl, accessToken, {
    expectedMimeType: 'video/mp4',
    maxBytes: boundedMaxBytes,
    timeoutMs,
    signal,
    fetchImpl,
    mediaLabel: 'video',
    itemLabel: 'MP4 video',
    codes: {
      unsafeUrl: 'UNSAFE_GENERATED_VIDEO_URL',
      auth: 'GENERATED_VIDEO_DOWNLOAD_AUTH',
      failed: 'GENERATED_VIDEO_DOWNLOAD_FAILED',
      badMime: 'UNSUPPORTED_VIDEO_FORMAT',
      tooLarge: 'GENERATED_VIDEO_TOO_LARGE',
      invalidBytes: 'GENERATED_VIDEO_INVALID_BYTES',
      timeout: 'GENERATED_VIDEO_DOWNLOAD_TIMEOUT',
    },
  });
  const urlObj = new URL(targetUrl);
  const filenameFromUrl = sanitizeVideoFilename(urlObj.searchParams.get('filename'));
  return {
    data,
    mimeType,
    filename: filenameFromUrl,
  };
}
