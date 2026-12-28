import {
  preflightGeneratedImageOutputPath,
  saveGeneratedImageFile,
  saveGeneratedMediaFile,
} from '../mcp/tools.js';
import { DEFAULT_VIDEO_GEN_TIMEOUT_MS } from '../../src/gateway/native-video-generation.mjs';
import { DEFAULT_CLI_TIMEOUT_MS, buildImageArgs, usageError } from './cli-args.js';
import { MAX_STDIN_SEARCH_BYTES, readPipedStdin } from './cli-io.js';

export async function handleImage({ parsed, handlers, cwd, stdin, stdout, signal }) {
  if (parsed.output === '-' && parsed.json) {
    throw usageError('Cannot combine `-o -` (raw image bytes to stdout) with `--json`');
  }
  if (parsed.output === '-' && stdout.isTTY) {
    throw usageError('Refusing to write raw binary image bytes to a TTY; redirect stdout (e.g. `-o - > image.jpg`) or pass `-o <file>`');
  }
  const positionalPrompt = parsed.positionals.join(' ').trim();
  const pipedPrompt = (await readPipedStdin(stdin, MAX_STDIN_SEARCH_BYTES, { signal })).trim();
  const prompt = positionalPrompt && pipedPrompt
    ? `${positionalPrompt}\n\n${pipedPrompt}`
    : positionalPrompt || pipedPrompt;
  if (!prompt) {
    throw usageError('Image prompt is required. Usage: gemini-app image [options] <prompt...>');
  }
  if (parsed.output && parsed.output !== '-') {
    preflightGeneratedImageOutputPath(parsed.output, cwd);
  }
  const imageArgs = buildImageArgs(parsed.images);
  const generated = await handlers.runGeminiGenerateImage(
    {
      prompt,
      ...(parsed.aspectRatio !== undefined ? { aspect_ratio: parsed.aspectRatio } : {}),
      ...(parsed.model !== undefined ? { model: parsed.model } : {}),
      ...(imageArgs ? { images: imageArgs } : {}),
    },
    {
      signal,
      timeoutMs: parsed.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
    },
  );
  if (signal.aborted) {
    throw Object.assign(new Error('Image generation was cancelled before writing output.'), {
      code: 'REQUEST_CANCELLED',
    });
  }
  if (parsed.output === '-') {
    stdout.write(generated.data);
    return 0;
  }
  const savedPath = await saveGeneratedImageFile(
    generated.data,
    generated.mimeType,
    parsed.output || null,
    cwd,
    { filenamePrefix: 'gemini-image', createDefaultDirMode: 0o755, baseDir: cwd },
  );
  if (parsed.json) {
    stdout.write(
      JSON.stringify(
        {
          ok: true,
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
        null,
        2,
      ) + '\n',
    );
  } else {
    stdout.write(`${savedPath}\n`);
  }
  return 0;
}

export async function handleMusic({ parsed, handlers, cwd, stdin, stdout, stderr, signal }) {
  if (parsed.output === '-' && parsed.json) {
    throw usageError('Cannot combine `-o -` (raw music bytes to stdout) with `--json`');
  }
  if (parsed.output === '-' && stdout.isTTY) {
    throw usageError('Refusing to write raw binary music bytes to a TTY; redirect stdout (e.g. `-o - > track.mp3`) or pass `-o <file>`');
  }
  const positionalPrompt = parsed.positionals.join(' ').trim();
  const pipedPrompt = (await readPipedStdin(stdin, MAX_STDIN_SEARCH_BYTES, { signal })).trim();
  const prompt = positionalPrompt && pipedPrompt
    ? `${positionalPrompt}\n\n${pipedPrompt}`
    : positionalPrompt || pipedPrompt;
  if (!prompt) {
    throw usageError('Music prompt is required. Usage: gemini-app music [options] <prompt...>');
  }
  const resolvedOut = parsed.output && parsed.output !== '-'
    ? preflightGeneratedImageOutputPath(parsed.output, cwd)
    : null;
  const resolvedCover = parsed.cover
    ? preflightGeneratedImageOutputPath(parsed.cover, cwd)
    : null;
  if (resolvedOut && resolvedCover && resolvedOut === resolvedCover) {
    throw usageError('`--output` and `--cover` must be distinct file paths');
  }
  const generated = await handlers.runGeminiGenerateMusic(
    {
      prompt,
      ...(parsed.format !== undefined ? { format: parsed.format } : {}),
      ...(parsed.model !== undefined ? { model: parsed.model } : {}),
      ...(parsed.cover ? { include_cover: true } : {}),
    },
    {
      signal,
      timeoutMs: parsed.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
      allowModel: true,
    },
  );
  if (signal.aborted) {
    throw Object.assign(new Error('Music generation was cancelled before writing output.'), {
      code: 'REQUEST_CANCELLED',
    });
  }
  // Primary track is always delivered/saved first so an optional cover write failure
  // can never discard a committed music track.
  if (parsed.output === '-') {
    stdout.write(generated.data);
    if (parsed.cover && generated.cover) {
      try {
        await saveGeneratedMediaFile(
          generated.cover.data,
          generated.cover.mimeType,
          parsed.cover,
          cwd,
          { filenamePrefix: 'gemini-music-cover', createDefaultDirMode: 0o755, baseDir: cwd, mediaLabel: 'cover art', saveErrorCode: 'IMAGE_SAVE_FAILED' },
        );
      } catch (coverSaveErr) {
        stderr.write(`Warning: failed to save optional cover art: ${coverSaveErr?.message || coverSaveErr}\n`);
      }
    }
    return 0;
  }
  const savedPath = await saveGeneratedMediaFile(
    generated.data,
    generated.mimeType,
    parsed.output || null,
    cwd,
    { filenamePrefix: 'gemini-music', createDefaultDirMode: 0o755, baseDir: cwd, mediaLabel: 'music', saveErrorCode: 'MUSIC_SAVE_FAILED' },
  );
  let savedCoverPath = null;
  let coverWarning = null;
  if (parsed.cover && generated.cover) {
    try {
      savedCoverPath = await saveGeneratedMediaFile(
        generated.cover.data,
        generated.cover.mimeType,
        parsed.cover,
        cwd,
        { filenamePrefix: 'gemini-music-cover', createDefaultDirMode: 0o755, baseDir: cwd, mediaLabel: 'cover art', saveErrorCode: 'IMAGE_SAVE_FAILED' },
      );
    } catch (coverSaveErr) {
      coverWarning = `Failed to save optional cover art: ${coverSaveErr?.message || coverSaveErr}`;
      stderr.write(`Warning: ${coverWarning}\n`);
    }
  }
  if (parsed.json) {
    stdout.write(
      JSON.stringify(
        {
          ok: true,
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
        null,
        2,
      ) + '\n',
    );
  } else {
    stdout.write(`${savedPath}\n`);
    if (savedCoverPath) stdout.write(`${savedCoverPath}\n`);
  }
  return 0;
}

export async function handleVideo({ parsed, handlers, cwd, stdin, stdout, stderr, signal }) {
  if (parsed.output === '-' && parsed.json) {
    throw usageError('Cannot combine `-o -` (raw video bytes to stdout) with `--json`');
  }
  if (parsed.output === '-' && stdout.isTTY) {
    throw usageError('Refusing to write raw binary video bytes to a TTY; redirect stdout (e.g. `-o - > video.mp4`) or pass `-o <file>`');
  }
  const positionalPrompt = parsed.positionals.join(' ').trim();
  const pipedPrompt = (await readPipedStdin(stdin, MAX_STDIN_SEARCH_BYTES, { signal })).trim();
  const prompt = positionalPrompt && pipedPrompt
    ? `${positionalPrompt}\n\n${pipedPrompt}`
    : positionalPrompt || pipedPrompt;
  if (!prompt) {
    throw usageError('Video prompt is required. Usage: gemini-app video [options] <prompt...>');
  }
  const resolvedOut = parsed.output && parsed.output !== '-'
    ? preflightGeneratedImageOutputPath(parsed.output, cwd)
    : null;
  const resolvedThumbnail = parsed.thumbnail
    ? preflightGeneratedImageOutputPath(parsed.thumbnail, cwd)
    : null;
  if (resolvedOut && resolvedThumbnail && resolvedOut === resolvedThumbnail) {
    throw usageError('`--output` and `--thumbnail` must be distinct file paths');
  }
  const generated = await handlers.runGeminiGenerateVideo(
    {
      prompt,
      ...(parsed.format !== undefined ? { format: parsed.format } : {}),
      ...(parsed.aspectRatio !== undefined ? { aspect_ratio: parsed.aspectRatio } : {}),
      ...(parsed.model !== undefined ? { model: parsed.model } : {}),
      ...(parsed.images.length ? { images: buildImageArgs(parsed.images) } : {}),
      ...(parsed.videos.length ? { videos: buildImageArgs(parsed.videos) } : {}),
      ...(parsed.thumbnail ? { include_thumbnail: true } : {}),
    },
    {
      signal,
      timeoutMs: parsed.timeoutMs ?? DEFAULT_VIDEO_GEN_TIMEOUT_MS,
      allowModel: true,
    },
  );
  if (signal.aborted) {
    throw Object.assign(new Error('Video generation was cancelled before writing output.'), {
      code: 'REQUEST_CANCELLED',
      generationCommitted: true,
    });
  }
  // Primary MP4 is always delivered/saved first so an optional thumbnail write failure
  // can never discard a committed video.
  if (parsed.output === '-') {
    stdout.write(generated.data);
    if (parsed.thumbnail && generated.thumbnail) {
      try {
        await saveGeneratedMediaFile(
          generated.thumbnail.data,
          generated.thumbnail.mimeType,
          parsed.thumbnail,
          cwd,
          { filenamePrefix: 'gemini-video-thumb', createDefaultDirMode: 0o755, baseDir: cwd, mediaLabel: 'video thumbnail', saveErrorCode: 'IMAGE_SAVE_FAILED' },
        );
      } catch (thumbSaveErr) {
        stderr.write(`Warning: failed to save optional video thumbnail: ${thumbSaveErr?.message || thumbSaveErr}\n`);
      }
    }
    return 0;
  }
  let savedPath;
  const isGif = generated.format === 'gif';
  try {
    savedPath = await saveGeneratedMediaFile(
      generated.data,
      generated.mimeType,
      parsed.output || null,
      cwd,
      { filenamePrefix: isGif ? 'gemini-gif' : 'gemini-video', createDefaultDirMode: 0o755, baseDir: cwd, mediaLabel: isGif ? 'GIF' : 'video', saveErrorCode: 'VIDEO_SAVE_FAILED' },
    );
  } catch (saveErr) {
    if (saveErr && typeof saveErr === 'object') saveErr.generationCommitted = true;
    throw saveErr;
  }
  let savedThumbnailPath = null;
  let thumbnailWarning = null;
  if (parsed.thumbnail && generated.thumbnail) {
    try {
      savedThumbnailPath = await saveGeneratedMediaFile(
        generated.thumbnail.data,
        generated.thumbnail.mimeType,
        parsed.thumbnail,
        cwd,
        { filenamePrefix: 'gemini-video-thumb', createDefaultDirMode: 0o755, baseDir: cwd, mediaLabel: 'video thumbnail', saveErrorCode: 'IMAGE_SAVE_FAILED' },
      );
    } catch (thumbSaveErr) {
      thumbnailWarning = `Failed to save optional video thumbnail: ${thumbSaveErr?.message || thumbSaveErr}`;
      stderr.write(`Warning: ${thumbnailWarning}\n`);
    }
  }
  if (parsed.json) {
    stdout.write(
      JSON.stringify(
        {
          ok: true,
          path: savedPath,
          ...(savedThumbnailPath ? { thumbnailPath: savedThumbnailPath } : {}),
          ...(thumbnailWarning ? { thumbnailWarning } : {}),
          aspectRatio: generated.aspectRatio,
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
        null,
        2,
      ) + '\n',
    );
  } else {
    stdout.write(`${savedPath}\n`);
    if (savedThumbnailPath) stdout.write(`${savedThumbnailPath}\n`);
  }
  return 0;
}
