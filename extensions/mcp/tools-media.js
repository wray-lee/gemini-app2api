import {
  runNativeImageGeneration,
  downloadGeneratedImage as defaultDownloadGeneratedImage,
  MAX_IMAGE_GEN_REFERENCE_IMAGES,
} from '../../src/gateway/native-image-generation.mjs';
import {
  runNativeMusicGeneration,
  downloadGeneratedMusic as defaultDownloadGeneratedMusic,
} from '../../src/gateway/native-music-generation.mjs';
import {
  runNativeVideoGeneration,
  pollNativeVideoTurn as defaultPollVideoTurn,
  downloadGeneratedVideo as defaultDownloadGeneratedVideo,
  DEFAULT_VIDEO_GEN_TIMEOUT_MS,
  MAX_VIDEO_GEN_REFERENCE_IMAGES,
  MAX_VIDEO_GEN_REFERENCE_VIDEOS,
} from '../../src/gateway/native-video-generation.mjs';
import {
  isStandardImageTier,
  isHighResImageTier,
} from '../../src/gateway/subscription.mjs';
import {
  normalizeGeminiGenerateImageArgs,
  normalizeGeminiGenerateMusicArgs,
  normalizeGeminiGenerateVideoArgs,
} from '../../src/gateway/mcp-core.mjs';
import { CONNECTION_MODE_GATEWAY } from './settings.js';
import {
  createAttachmentByteBudget,
  loadReferenceImagesAsync,
  loadReferenceVideosAsync,
  preflightGeneratedImageOutputPath,
  saveGeneratedMediaFile,
  saveGeneratedImageFile,
} from './tools-attachments.js';
import {
  DEFAULT_TIMEOUT_MS,
  MAX_INLINE_MCP_IMAGE_BYTES,
  toDataUrlList,
} from './tools-definitions.js';

export function createMediaToolHandlers({
  authManager,
  openTurn,
  uploadImages,
  downloadGeneratedImage = defaultDownloadGeneratedImage,
  downloadGeneratedMusic = defaultDownloadGeneratedMusic,
  downloadGeneratedVideo = defaultDownloadGeneratedVideo,
  pollVideoTurn = defaultPollVideoTurn,
  videoPollIntervalMs,
  defaultOutputDir,
  defaultMusicOutputDir,
  defaultVideoOutputDir,
  effectiveDeleteConversation,
  imageBlobCache,
  gatewayClient,
  resolveRequestRoute,
  assertRouteUnchanged,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  async function runGeminiGenerateImage(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Image generation was cancelled.'), { code: 'REQUEST_CANCELLED', status: 499 });
    }
    const route = resolveRequestRoute();
    const effectiveTimeout = reqTimeoutMs ?? timeoutMs;
    const deadlineAt = Date.now() + effectiveTimeout;
    if (route.mode === CONNECTION_MODE_GATEWAY) {
      const gw = route.gateway;
      const loadedImages = await loadReferenceImagesAsync(args?.images, MAX_IMAGE_GEN_REFERENCE_IMAGES);
      if (args?.images !== undefined) assertRouteUnchanged(route);
      const explicitModel = typeof args?.model === 'string' && args.model.trim() ? args.model.trim() : null;
      const normalized = normalizeGeminiGenerateImageArgs(
        { ...args, ...(loadedImages !== undefined ? { images: loadedImages } : {}) },
        {
          allowOutputPath: true,
          allowAutoModel: true,
          defaultModel: explicitModel || 'nano-banana',
          loadReferenceImages: (items) => items,
        },
      );
      const refDataUrls = toDataUrlList(normalized.images);
      const generated = await gatewayClient.runImageGeneration({
        url: gw.url,
        apiKey: gw.apiKey,
        body: {
          prompt: normalized.prompt,
          ...(explicitModel ? { model: normalized.model } : {}),
          ...(normalized.aspectRatio ? { aspect_ratio: normalized.aspectRatio } : {}),
          ...(args?.quality !== undefined ? { quality: normalized.quality } : {}),
          response_format: 'b64_json',
          ...(refDataUrls.length ? { images: refDataUrls } : {}),
        },
        signal,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
      });
      return {
        ...generated,
        outputPath: normalized.outputPath,
      };
    }
    const loadedImages = await loadReferenceImagesAsync(args?.images, MAX_IMAGE_GEN_REFERENCE_IMAGES);
    if (args?.images !== undefined) assertRouteUnchanged(route);
    const cred = await authManager.getValidCredential({ signal });
    const confirmedTier = cred.subscriptionRpc === 'GetUserStatus' ? cred.subscriptionTier : 'unknown';
    const defaultModel = confirmedTier === 'free' ? 'gemini-auto' : 'nano-banana';
    const requestedModel = typeof args?.model === 'string' && args.model.trim() ? args.model.trim() : defaultModel;
    const normalized = normalizeGeminiGenerateImageArgs(
      { ...args, ...(loadedImages !== undefined ? { images: loadedImages } : {}) },
      {
        allowOutputPath: true,
        allowAutoModel: true,
        defaultModel: requestedModel,
        loadReferenceImages: (items) => items,
      },
    );
    const assertDirectImageQualityEligible = (quality, credential) => {
      if (quality !== 'high') return;
      const tier = credential?.subscriptionRpc === 'GetUserStatus' ? credential.subscriptionTier : 'unknown';
      if (isHighResImageTier(tier)) return;
      if (isStandardImageTier(tier)) {
        throw Object.assign(
          new Error(
            `Image quality "high" requires a confirmed Google AI Pro or Ultra account; current account is confirmed "${tier}". Use quality="standard" or "auto" instead.`,
          ),
          { code: 'IMAGE_QUALITY_REQUIRES_PRO', status: 403 },
        );
      }
      throw Object.assign(
        new Error(
          'Image quality "high" requires a confirmed Google AI Pro or Ultra subscription; current account tier is unconfirmed. Refresh sign-in or use quality="auto".',
        ),
        { code: 'IMAGE_QUALITY_TIER_UNCONFIRMED', status: 403 },
      );
    };

    const refreshSameAccountCred = async () =>
      await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });

    const refreshDownloadAccessToken = async () => (await refreshSameAccountCred()).access;

    const runOnce = (credential, allowDownloadRefresh) => {
      assertDirectImageQualityEligible(normalized.quality, credential);
      return runNativeImageGeneration(credential.access, normalized, {
        signal,
        deadlineAt,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
        accountId: credential.accountKey || 'mcp',
        blobCache: imageBlobCache,
        ...(typeof authManager.getClientInstanceId === 'function' ? { clientInstanceId: authManager.getClientInstanceId() } : {}),
        ...(allowDownloadRefresh ? { refreshAccessToken: refreshDownloadAccessToken } : {}),
        ...(uploadImages ? { uploadImages } : {}),
        openTurn,
        downloadImage: downloadGeneratedImage,
      });
    };

    let result;
    try {
      result = await runOnce(cred, true);
    } catch (err) {
      // Only retry full generation on pre-generation auth failures; never replay a committed generation.
      if (!err?.generationCommitted && err?.code === 'NATIVE_PERMISSION_OR_AUTH' && !signal?.aborted && Date.now() < deadlineAt) {
        const refreshedCred = await refreshSameAccountCred();
        result = await runOnce(refreshedCred, false);
      } else {
        throw err;
      }
    }

    const first = result.images[0];
    return {
      data: first.data,
      mimeType: first.mimeType,
      width: first.width,
      height: first.height,
      model: result.model,
      attribution: result.attribution,
      outputPath: normalized.outputPath,
      ...(first.imageId ? { imageId: first.imageId } : {}),
      ...(first.generator ? { generator: first.generator } : {}),
    };
  }

  async function handleGeminiGenerateImage(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    if (typeof args?.output_path === 'string' && args.output_path.trim()) {
      preflightGeneratedImageOutputPath(args.output_path.trim());
    }
    const generated = await runGeminiGenerateImage(args, { signal, timeoutMs: reqTimeoutMs });
    if (signal?.aborted) {
      throw Object.assign(new Error('Image generation was cancelled before saving file.'), {
        code: 'REQUEST_CANCELLED',
        status: 499,
        generationCommitted: true,
      });
    }

    let savedPath;
    try {
      savedPath = await saveGeneratedImageFile(
        generated.data,
        generated.mimeType,
        generated.outputPath,
        defaultOutputDir,
      );
    } catch (saveErr) {
      if (saveErr && typeof saveErr === 'object') saveErr.generationCommitted = true;
      throw saveErr;
    }
    const dimPrefix = generated.width && generated.height ? `${generated.width}x${generated.height} ` : '';
    const lines = [
      `Generated image saved to: ${savedPath}`,
      `Dimensions: ${dimPrefix}(${generated.mimeType}, ${generated.data.length} bytes)`.replace('Dimensions: (', 'Image: ('),
      ...(generated.attribution ? [`Model: ${generated.attribution}`] : []),
    ];
    const content = [{ type: 'text', text: lines.join('\n') }];
    if (generated.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
      content.push({
        type: 'image',
        data: generated.data.toString('base64'),
        mimeType: generated.mimeType,
      });
    }
    return {
      content,
      _meta: {
        path: savedPath,
        mimeType: generated.mimeType,
        width: generated.width,
        height: generated.height,
        bytes: generated.data.length,
        model: generated.model,
        ...(generated.attribution ? { attribution: generated.attribution } : {}),
        ...(generated.conversationCleanedUp !== null && generated.conversationCleanedUp !== undefined
          ? { conversationCleanedUp: generated.conversationCleanedUp }
          : {}),
      },
    };
  }

  async function runGeminiGenerateMusic(args, { signal, timeoutMs: reqTimeoutMs, allowModel = false } = {}) {
    const route = resolveRequestRoute();
    const effectiveTimeoutMs = reqTimeoutMs ?? timeoutMs;
    const deadlineAt = Date.now() + effectiveTimeoutMs;
    if (route.mode === CONNECTION_MODE_GATEWAY) {
      const gw = route.gateway;
      const normalized = normalizeGeminiGenerateMusicArgs(
        args,
        {
          allowOutputPath: true,
          allowModel,
          allowAutoModel: true,
          defaultModel: 'lyria',
        },
      );
      const generated = await gatewayClient.runMusicGeneration({
        url: gw.url,
        apiKey: gw.apiKey,
        body: {
          prompt: normalized.prompt,
          format: normalized.format,
          include_cover: normalized.includeCover,
          ...(allowModel && args?.model ? { model: normalized.model } : {}),
        },
        signal,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
      });
      return {
        ...generated,
        outputPath: normalized.outputPath,
        coverOutputPath: normalized.coverOutputPath,
      };
    }
    const cred = await authManager.getValidCredential({ signal });
    const confirmedTier = cred.subscriptionRpc === 'GetUserStatus' ? cred.subscriptionTier : 'unknown';
    const defaultModel = confirmedTier === 'free' ? 'gemini-auto' : 'lyria';
    const normalized = normalizeGeminiGenerateMusicArgs(
      args,
      {
        allowOutputPath: true,
        allowModel,
        allowAutoModel: true,
        defaultModel,
      },
    );

    const refreshSameAccount = async () => {
      const refreshed = await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });
      return refreshed.access;
    };

    const runOnce = (accessToken, allowDownloadRefresh) =>
      runNativeMusicGeneration(accessToken, normalized, {
        signal,
        deadlineAt,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
        ...(typeof authManager.getClientInstanceId === 'function' ? { clientInstanceId: authManager.getClientInstanceId() } : {}),
        ...(allowDownloadRefresh ? { refreshAccessToken: refreshSameAccount } : {}),
        openTurn,
        downloadMusic: downloadGeneratedMusic,
        downloadCover: downloadGeneratedImage,
      });

    let result;
    try {
      result = await runOnce(cred.access, true);
    } catch (err) {
      // Only retry full generation on pre-generation auth failures; never replay a committed generation.
      if (!err?.generationCommitted && err?.code === 'NATIVE_PERMISSION_OR_AUTH' && !signal?.aborted && Date.now() < deadlineAt) {
        const freshAccess = await refreshSameAccount();
        result = await runOnce(freshAccess, false);
      } else {
        throw err;
      }
    }

    const first = result.tracks[0];
    return {
      data: first.data,
      format: first.format,
      mimeType: first.mimeType,
      filename: first.filename,
      ...(first.durationMs ? { durationMs: first.durationMs } : {}),
      ...(first.cover ? { cover: first.cover } : {}),
      model: result.model,
      attribution: result.attribution,
      outputPath: normalized.outputPath,
      coverOutputPath: normalized.coverOutputPath,
    };
  }

  async function handleGeminiGenerateMusic(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const preflightOut = typeof args?.output_path === 'string' && args.output_path.trim()
      ? preflightGeneratedImageOutputPath(args.output_path.trim())
      : null;
    const preflightCover = typeof args?.cover_output_path === 'string' && args.cover_output_path.trim()
      ? preflightGeneratedImageOutputPath(args.cover_output_path.trim())
      : null;
    if (preflightOut && preflightCover && preflightOut === preflightCover) {
      throw Object.assign(new Error('`output_path` and `cover_output_path` must be distinct paths.'), {
        code: 'INVALID_OUTPUT_PATH',
      });
    }
    const generated = await runGeminiGenerateMusic(args, { signal, timeoutMs: reqTimeoutMs });
    if (signal?.aborted) {
      throw Object.assign(new Error('Music generation was cancelled before saving file.'), {
        code: 'REQUEST_CANCELLED',
        status: 499,
        generationCommitted: true,
      });
    }

    let savedPath;
    try {
      savedPath = await saveGeneratedMediaFile(
        generated.data,
        generated.mimeType,
        generated.outputPath,
        defaultMusicOutputDir,
        { filenamePrefix: 'gemini-music', mediaLabel: 'music', saveErrorCode: 'MUSIC_SAVE_FAILED' },
      );
    } catch (saveErr) {
      if (saveErr && typeof saveErr === 'object') saveErr.generationCommitted = true;
      throw saveErr;
    }
    let savedCoverPath = null;
    let coverWarning = null;
    if (generated.cover && (generated.coverOutputPath || args?.include_cover === true)) {
      try {
        savedCoverPath = await saveGeneratedMediaFile(
          generated.cover.data,
          generated.cover.mimeType,
          generated.coverOutputPath,
          defaultMusicOutputDir,
          { filenamePrefix: 'gemini-music-cover', mediaLabel: 'cover art', saveErrorCode: 'IMAGE_SAVE_FAILED' },
        );
      } catch (coverSaveErr) {
        // Supplemental cover save failure must never discard or obscure the saved primary track.
        coverWarning = `Failed to save optional cover art: ${coverSaveErr?.message || coverSaveErr}`;
      }
    }
    const durSec = generated.durationMs ? `${(generated.durationMs / 1000).toFixed(1)}s` : null;
    const lines = [
      `Generated music track saved to: ${savedPath}`,
      `Track: ${generated.filename} (${generated.mimeType}, ${generated.data.length} bytes${durSec ? `, ${durSec}` : ''})`,
      ...(savedCoverPath
        ? [
            `Cover art saved to: ${savedCoverPath}${
              generated.cover.width && generated.cover.height
                ? ` (${generated.cover.width}x${generated.cover.height})`
                : ''
            }`,
          ]
        : []),
      ...(coverWarning ? [`Warning: ${coverWarning}`] : []),
      ...(generated.attribution ? [`Model: ${generated.attribution}`] : []),
    ];
    const content = [{ type: 'text', text: lines.join('\n') }];
    if (generated.cover && generated.cover.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
      content.push({
        type: 'image',
        data: generated.cover.data.toString('base64'),
        mimeType: generated.cover.mimeType,
      });
    }
    return {
      content,
      _meta: {
        path: savedPath,
        ...(savedCoverPath ? { coverPath: savedCoverPath } : {}),
        ...(coverWarning ? { coverWarning } : {}),
        format: generated.format,
        mimeType: generated.mimeType,
        filename: generated.filename,
        bytes: generated.data.length,
        ...(generated.durationMs ? { durationMs: generated.durationMs } : {}),
        model: generated.model,
        ...(generated.attribution ? { attribution: generated.attribution } : {}),
        ...(generated.conversationCleanedUp !== null && generated.conversationCleanedUp !== undefined
          ? { conversationCleanedUp: generated.conversationCleanedUp }
          : {}),
      },
    };
  }

  async function runGeminiGenerateVideo(args, { signal, timeoutMs: reqTimeoutMs, allowModel = false } = {}) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Video generation was cancelled.'), { code: 'REQUEST_CANCELLED', status: 499 });
    }
    const route = resolveRequestRoute();
    const effectiveTimeoutMs = reqTimeoutMs ?? Math.max(timeoutMs, DEFAULT_VIDEO_GEN_TIMEOUT_MS);
    const deadlineAt = Date.now() + effectiveTimeoutMs;
    if (route.mode === CONNECTION_MODE_GATEWAY) {
      const gw = route.gateway;
      const byteBudget = createAttachmentByteBudget();
      const loadedImages = await loadReferenceImagesAsync(args?.images, MAX_VIDEO_GEN_REFERENCE_IMAGES, byteBudget);
      const loadedVideos = await loadReferenceVideosAsync(args?.videos, MAX_VIDEO_GEN_REFERENCE_VIDEOS, byteBudget);
      if (args?.images !== undefined || args?.videos !== undefined) assertRouteUnchanged(route);
      const normalized = normalizeGeminiGenerateVideoArgs(
        {
          ...args,
          ...(loadedImages !== undefined ? { images: loadedImages } : {}),
          ...(loadedVideos !== undefined ? { videos: loadedVideos } : {}),
        },
        {
          allowOutputPath: true,
          allowModel,
          defaultModel: 'veo',
          loadReferenceImages: (items) => items,
          loadReferenceVideos: (items) => items,
        },
      );
      const refDataUrls = toDataUrlList(normalized.images);
      const refVideoDataUrls = toDataUrlList(normalized.videos);
      const generated = await gatewayClient.runVideoGeneration({
        url: gw.url,
        apiKey: gw.apiKey,
        body: {
          prompt: normalized.prompt,
          ...(allowModel && args?.model ? { model: normalized.model } : {}),
          aspect_ratio: normalized.aspectRatio,
          format: normalized.format,
          include_thumbnail: normalized.includeThumbnail,
          ...(refDataUrls.length ? { images: refDataUrls } : {}),
          ...(refVideoDataUrls.length ? { videos: refVideoDataUrls } : {}),
        },
        signal,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
      });
      return {
        ...generated,
        outputPath: normalized.outputPath,
        thumbnailOutputPath: normalized.thumbnailOutputPath,
      };
    }
    const byteBudget = createAttachmentByteBudget();
    const loadedImages = await loadReferenceImagesAsync(args?.images, MAX_VIDEO_GEN_REFERENCE_IMAGES, byteBudget);
    const loadedVideos = await loadReferenceVideosAsync(args?.videos, MAX_VIDEO_GEN_REFERENCE_VIDEOS, byteBudget);
    if (args?.images !== undefined || args?.videos !== undefined) assertRouteUnchanged(route);
    const cred = await authManager.getValidCredential({ signal });
    const normalized = normalizeGeminiGenerateVideoArgs(
      {
        ...args,
        ...(loadedImages !== undefined ? { images: loadedImages } : {}),
        ...(loadedVideos !== undefined ? { videos: loadedVideos } : {}),
      },
      {
        allowOutputPath: true,
        allowModel,
        defaultModel: 'veo',
        loadReferenceImages: (items) => items,
        loadReferenceVideos: (items) => items,
      },
    );

    const refreshSameAccount = async () => {
      const refreshed = await authManager.getValidCredential({
        signal,
        forceRefresh: true,
        expectedAccountEpoch: cred.accountEpoch,
      });
      return refreshed.access;
    };

    const runOnce = (accessToken, allowDownloadRefresh) =>
      runNativeVideoGeneration(accessToken, normalized, {
        signal,
        deadlineAt,
        timeoutMs: Math.max(1, deadlineAt - Date.now()),
        ...(videoPollIntervalMs !== undefined ? { pollIntervalMs: videoPollIntervalMs } : {}),
        ...(typeof authManager.getClientInstanceId === 'function' ? { clientInstanceId: authManager.getClientInstanceId() } : {}),
        ...(allowDownloadRefresh ? { refreshAccessToken: refreshSameAccount } : {}),
        ...(uploadImages ? { uploadImages } : {}),
        openTurn,
        pollTurn: pollVideoTurn,
        downloadVideo: downloadGeneratedVideo,
        downloadThumbnail: downloadGeneratedImage,
        deleteConversation: effectiveDeleteConversation,
      });

    let result;
    try {
      result = await runOnce(cred.access, true);
    } catch (err) {
      // Only retry full generation on pre-commit auth failures; never replay a committed Veo job.
      if (!err?.generationCommitted && err?.code === 'NATIVE_PERMISSION_OR_AUTH' && !signal?.aborted && Date.now() < deadlineAt) {
        const freshAccess = await refreshSameAccount();
        result = await runOnce(freshAccess, false);
      } else {
        throw err;
      }
    }

    const first = result.videos[0];
    return {
      data: first.data,
      format: first.format,
      aspectRatio: first.aspectRatio || normalized.aspectRatio,
      mimeType: first.mimeType,
      filename: first.filename,
      ...(first.width ? { width: first.width } : {}),
      ...(first.height ? { height: first.height } : {}),
      ...(first.durationMs ? { durationMs: first.durationMs } : {}),
      ...(first.thumbnail ? { thumbnail: first.thumbnail } : {}),
      model: result.model,
      attribution: result.attribution,
      outputPath: normalized.outputPath,
      thumbnailOutputPath: normalized.thumbnailOutputPath,
    };
  }

  async function handleGeminiGenerateVideo(args, { signal, timeoutMs: reqTimeoutMs } = {}) {
    const preflightOut = typeof args?.output_path === 'string' && args.output_path.trim()
      ? preflightGeneratedImageOutputPath(args.output_path.trim())
      : null;
    const preflightThumb = typeof args?.thumbnail_output_path === 'string' && args.thumbnail_output_path.trim()
      ? preflightGeneratedImageOutputPath(args.thumbnail_output_path.trim())
      : null;
    if (preflightOut && preflightThumb && preflightOut === preflightThumb) {
      throw Object.assign(new Error('`output_path` and `thumbnail_output_path` must be distinct paths.'), {
        code: 'INVALID_OUTPUT_PATH',
      });
    }
    const generated = await runGeminiGenerateVideo(args, { signal, timeoutMs: reqTimeoutMs });
    if (signal?.aborted) {
      throw Object.assign(new Error('Video generation was cancelled before saving file.'), {
        code: 'REQUEST_CANCELLED',
        status: 499,
        generationCommitted: true,
      });
    }

    let savedPath;
    const isGif = generated.format === 'gif';
    try {
      savedPath = await saveGeneratedMediaFile(
        generated.data,
        generated.mimeType,
        generated.outputPath,
        defaultVideoOutputDir,
        { filenamePrefix: isGif ? 'gemini-gif' : 'gemini-video', mediaLabel: isGif ? 'GIF' : 'video', saveErrorCode: 'VIDEO_SAVE_FAILED' },
      );
    } catch (saveErr) {
      if (saveErr && typeof saveErr === 'object') saveErr.generationCommitted = true;
      throw saveErr;
    }
    let savedThumbnailPath = null;
    let thumbnailWarning = null;
    if (generated.thumbnail && (generated.thumbnailOutputPath || args?.include_thumbnail === true)) {
      try {
        savedThumbnailPath = await saveGeneratedMediaFile(
          generated.thumbnail.data,
          generated.thumbnail.mimeType,
          generated.thumbnailOutputPath,
          defaultVideoOutputDir,
          { filenamePrefix: 'gemini-video-thumb', mediaLabel: 'thumbnail', saveErrorCode: 'IMAGE_SAVE_FAILED' },
        );
      } catch (thumbSaveErr) {
        thumbnailWarning = `Failed to save optional thumbnail: ${thumbSaveErr?.message || thumbSaveErr}`;
      }
    }
    const durSec = generated.durationMs ? `${(generated.durationMs / 1000).toFixed(1)}s` : null;
    const dims = generated.width && generated.height ? `${generated.width}x${generated.height}` : null;
    const lines = [
      `Generated video saved to: ${savedPath}`,
      `Video: ${generated.filename} (${generated.mimeType}, ${generated.data.length} bytes${dims ? `, ${dims}` : ''}${durSec ? `, ${durSec}` : ''})`,
      ...(savedThumbnailPath
        ? [
            `Thumbnail saved to: ${savedThumbnailPath}${
              generated.thumbnail.width && generated.thumbnail.height
                ? ` (${generated.thumbnail.width}x${generated.thumbnail.height})`
                : ''
            }`,
          ]
        : []),
      ...(thumbnailWarning ? [`Warning: ${thumbnailWarning}`] : []),
      ...(generated.attribution ? [`Model: ${generated.attribution}`] : []),
    ];
    const content = [{ type: 'text', text: lines.join('\n') }];
    if (isGif && generated.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
      content.push({
        type: 'image',
        data: generated.data.toString('base64'),
        mimeType: generated.mimeType,
      });
    } else if (generated.thumbnail && generated.thumbnail.data.length <= MAX_INLINE_MCP_IMAGE_BYTES) {
      content.push({
        type: 'image',
        data: generated.thumbnail.data.toString('base64'),
        mimeType: generated.thumbnail.mimeType,
      });
    }
    return {
      content,
      _meta: {
        path: savedPath,
        ...(savedThumbnailPath ? { thumbnailPath: savedThumbnailPath } : {}),
        ...(thumbnailWarning ? { thumbnailWarning } : {}),
        format: generated.format,
        mimeType: generated.mimeType,
        filename: generated.filename,
        bytes: generated.data.length,
        ...(generated.width ? { width: generated.width } : {}),
        ...(generated.height ? { height: generated.height } : {}),
        ...(generated.durationMs ? { durationMs: generated.durationMs } : {}),
        model: generated.model,
        ...(generated.attribution ? { attribution: generated.attribution } : {}),
        ...(generated.conversationCleanedUp !== null && generated.conversationCleanedUp !== undefined
          ? { conversationCleanedUp: generated.conversationCleanedUp }
          : {}),
      },
    };
  }

  return {
    runGeminiGenerateImage,
    handleGeminiGenerateImage,
    runGeminiGenerateMusic,
    handleGeminiGenerateMusic,
    runGeminiGenerateVideo,
    handleGeminiGenerateVideo,
  };
}
