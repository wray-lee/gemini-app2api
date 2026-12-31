import { MODEL_SPECS } from '../../src/openai-contract.mjs';
import {
  formatMcpCitationsMarkdown,
  normalizeAskGeminiArgs,
} from '../../src/gateway/mcp-core.mjs';
import { runReadonlyHarnessLoop } from './readonly-tools.js';
import {
  DEFAULT_CLI_TIMEOUT_MS,
  DEFAULT_MAX_TURNS,
  buildImageArgs,
  normalizeCitations,
  parseThinkingArg,
  usageError,
} from './cli-args.js';
import {
  MAX_STDIN_ASK_BYTES,
  MAX_STDIN_SEARCH_BYTES,
  MAX_SYSTEM_FILE_BYTES,
  loadAttachedTextFiles,
  partitionAttachedFiles,
  loadResponseFormatFromSchemaArg,
  readPipedStdin,
  readRegularFileBounded,
  writeOutputFileSafe,
} from './cli-io.js';

export async function handleAsk({ parsed, handlers, stdin, stdout, stderr, signal, streamState }) {
  const positionalPrompt = parsed.positionals.join(' ').trim();
  const pipedText = (await readPipedStdin(stdin, MAX_STDIN_ASK_BYTES, { signal })).trim();
  const { inlineTextEntries, mediaFiles } = partitionAttachedFiles(parsed.files);
  const attachedFilesBlock = loadAttachedTextFiles(inlineTextEntries);
  const basePrompt = positionalPrompt && pipedText
    ? `${positionalPrompt}\n\n${pipedText}`
    : positionalPrompt || pipedText;
  const prompt = attachedFilesBlock && basePrompt
    ? `${attachedFilesBlock}\n\n${basePrompt}`
    : basePrompt || attachedFilesBlock;
  if (!prompt) {
    throw usageError('Prompt is required. Pass a prompt argument, attach --file, or pipe input on stdin.');
  }
  const system = parsed.systemFile !== undefined
    ? readRegularFileBounded(parsed.systemFile, MAX_SYSTEM_FILE_BYTES, 'System prompt file')
    : parsed.system;
  const responseFormat = parsed.schema !== undefined
    ? loadResponseFormatFromSchemaArg(parsed.schema)
    : undefined;
  const reqTimeoutMs = parsed.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;

  let result;

  if (parsed.tools) {
    const allowedModels = Object.keys(MODEL_SPECS);
    const askArgs = {
      prompt,
      ...(system !== undefined ? { system } : {}),
      ...(parsed.model !== undefined ? { model: parsed.model } : {}),
      ...(parsed.thinking !== undefined ? { thinking_level: parseThinkingArg(parsed.thinking) } : {}),
      ...(mediaFiles.length ? { files: buildImageArgs(mediaFiles) } : {}),
      ...(parsed.images.length ? { images: buildImageArgs(parsed.images) } : {}),
      ...(parsed.documents.length ? { documents: buildImageArgs(parsed.documents) } : {}),
    };
    let imageCache;
    let normalizedAsk;
    const hasAsyncLoaders =
      (mediaFiles.length && typeof handlers.loadLocalOrInlineFilePartsAsync === 'function') ||
      (parsed.images.length && typeof handlers.loadLocalOrInlineImagePartsAsync === 'function') ||
      (parsed.documents.length && typeof handlers.loadLocalOrInlineDocumentPartsAsync === 'function');
    if (hasAsyncLoaders) {
      normalizeAskGeminiArgs(askArgs, { allowedModels, loadFiles: () => [], loadImages: () => [], loadDocuments: () => [], deferThinking: true });
      imageCache = typeof handlers.createImageCache === 'function' ? handlers.createImageCache() : undefined;
      const byteBudget = typeof handlers.createAttachmentByteBudget === 'function' ? handlers.createAttachmentByteBudget() : undefined;
      const preloadedFiles = mediaFiles.length
        ? await handlers.loadLocalOrInlineFilePartsAsync(askArgs.files, { imageCache, byteBudget })
        : [];
      const preloadedImages = parsed.images.length
        ? await handlers.loadLocalOrInlineImagePartsAsync(askArgs.images, { imageCache, byteBudget })
        : [];
      const preloadedDocuments = parsed.documents.length
        ? await handlers.loadLocalOrInlineDocumentPartsAsync(askArgs.documents, { imageCache, byteBudget })
        : [];
      normalizedAsk = normalizeAskGeminiArgs(askArgs, {
        allowedModels,
        loadFiles: () => preloadedFiles,
        loadImages: () => preloadedImages,
        loadDocuments: () => preloadedDocuments,
        deferThinking: true,
      });
    } else {
      normalizedAsk = normalizeAskGeminiArgs(askArgs, {
        allowedModels,
        deferThinking: true,
        ...(typeof handlers.loadLocalOrInlineFileParts === 'function'
          ? { loadFiles: handlers.loadLocalOrInlineFileParts }
          : {}),
        ...(typeof handlers.loadLocalOrInlineImageParts === 'function'
          ? { loadImages: handlers.loadLocalOrInlineImageParts }
          : {}),
        ...(typeof handlers.loadLocalOrInlineDocumentParts === 'function'
          ? { loadDocuments: handlers.loadLocalOrInlineDocumentParts }
          : {}),
      });
    }
    const userMsg = normalizedAsk.messages[normalizedAsk.messages.length - 1];

    result = await runReadonlyHarnessLoop({
      runChatTurn: (payload, opts) =>
        handlers.runChatTurn(payload, {
          ...opts,
          modelExplicit: parsed.model !== undefined,
          ...(imageCache?.size ? { imageCache } : {}),
        }),
      model: normalizedAsk.model,
      thinkingLevel: normalizedAsk.thinking_level,
      system,
      userContent: userMsg.content,
      enabledTools: parsed.tools,
      cwd: parsed.cwd ?? process.cwd(),
      maxTurns: parsed.maxTurns ?? DEFAULT_MAX_TURNS,
      responseFormat,
      signal,
      timeoutMs: reqTimeoutMs,
      verbose: parsed.verbose,
      stderr,
    });
  } else {
    const shouldStream = !parsed.json && !parsed.output && !responseFormat && parsed.stream !== false;
    const onTextDelta = shouldStream
      ? (delta) => {
          if (!delta) return;
          stdout.write(delta);
          streamState.lastStreamedChar = delta[delta.length - 1];
        }
      : undefined;

    result = await handlers.runAskGemini(
      {
        prompt,
        ...(system !== undefined ? { system } : {}),
        ...(parsed.model !== undefined ? { model: parsed.model } : {}),
        ...(parsed.thinking !== undefined ? { thinking_level: parseThinkingArg(parsed.thinking) } : {}),
        ...(mediaFiles.length ? { files: buildImageArgs(mediaFiles) } : {}),
        ...(parsed.images.length ? { images: buildImageArgs(parsed.images) } : {}),
        ...(parsed.documents.length ? { documents: buildImageArgs(parsed.documents) } : {}),
      },
      {
        signal,
        onTextDelta,
        timeoutMs: reqTimeoutMs,
        ...(responseFormat ? { responseFormat } : {}),
      },
    );
  }
  if (result.incomplete) {
    const msg = `Response incomplete${result.incompleteReason ? ` (${result.incompleteReason})` : ''}`;
    if (parsed.json) {
      stderr.write(
        JSON.stringify({
          ok: false,
          code: result.incompleteReason || 'INCOMPLETE_RESPONSE',
          error: msg,
          model: result.model,
          partialContent: result.content,
          ...(result.turns !== undefined ? { turns: result.turns } : {}),
          ...(parsed.tools && Array.isArray(result.toolCalls) ? { toolCalls: result.toolCalls } : {}),
        }) + '\n',
      );
    } else {
      if (result.streamed && streamState.lastStreamedChar && streamState.lastStreamedChar !== '\n') {
        stdout.write('\n');
      }
      stderr.write(`Error: ${msg}\n`);
    }
    return 1;
  }

  if (parsed.json) {
    let parsedSchemaValue;
    if (responseFormat) {
      try { parsedSchemaValue = JSON.parse(result.content); } catch {}
    }
    const jsonOut =
      JSON.stringify(
        {
          ok: true,
          model: result.model,
          content: result.content,
          ...(parsedSchemaValue !== undefined ? { parsed: parsedSchemaValue } : {}),
          ...(result.usage ? { usage: result.usage } : {}),
          ...(result.turns !== undefined ? { turns: result.turns } : {}),
          ...(parsed.tools && Array.isArray(result.toolCalls) ? { toolCalls: result.toolCalls } : {}),
        },
        null,
        2,
      ) + '\n';
    if (parsed.output) {
      writeOutputFileSafe(parsed.output, jsonOut);
    } else {
      stdout.write(jsonOut);
    }
    return 0;
  }

  if (parsed.output) {
    writeOutputFileSafe(parsed.output, result.content.endsWith('\n') || !result.content ? result.content : `${result.content}\n`);
    return 0;
  }

  if (result.streamed) {
    if (streamState.lastStreamedChar && streamState.lastStreamedChar !== '\n') stdout.write('\n');
  } else if (result.content) {
    stdout.write(result.content.endsWith('\n') ? result.content : `${result.content}\n`);
  }
  return 0;
}

export async function handleSearch({ parsed, handlers, stdin, stdout, stderr, signal }) {
  const positionalQuery = parsed.positionals.join(' ').trim();
  const pipedQuery = (await readPipedStdin(stdin, MAX_STDIN_SEARCH_BYTES, { signal })).trim();
  const query = positionalQuery && pipedQuery
    ? `${positionalQuery}\n\n${pipedQuery}`
    : positionalQuery || pipedQuery;
  if (!query) {
    throw usageError('Query is required. Pass a search query argument or pipe input on stdin.');
  }
  const system = parsed.systemFile !== undefined
    ? readRegularFileBounded(parsed.systemFile, MAX_SYSTEM_FILE_BYTES, 'System prompt file')
    : parsed.system;

  const result = await handlers.runGeminiSearch(
    {
      query,
      ...(system !== undefined ? { system } : {}),
    },
    {
      signal,
      timeoutMs: parsed.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
    },
  );

  const sources = normalizeCitations(result.annotations);
  if (result.incomplete) {
    const msg = `Search response incomplete${result.incompleteReason ? ` (${result.incompleteReason})` : ''}`;
    if (parsed.json) {
      stderr.write(
        JSON.stringify({
          ok: false,
          code: result.incompleteReason || 'INCOMPLETE_RESPONSE',
          error: msg,
          model: result.model,
          partialContent: result.content,
          sources,
        }) + '\n',
      );
    } else {
      stderr.write(`Error: ${msg}\n`);
    }
    return 1;
  }

  if (parsed.json) {
    const jsonOut =
      JSON.stringify(
        {
          ok: true,
          model: result.model,
          content: result.content,
          sources,
          ...(result.usage ? { usage: result.usage } : {}),
        },
        null,
        2,
      ) + '\n';
    if (parsed.output) {
      writeOutputFileSafe(parsed.output, jsonOut);
    } else {
      stdout.write(jsonOut);
    }
    return 0;
  }

  const sourcesMd = parsed.noSources ? '' : formatMcpCitationsMarkdown(result.annotations);
  const rendered = (result.content || '') + sourcesMd;
  const finalOut = rendered && !rendered.endsWith('\n') ? `${rendered}\n` : rendered;
  if (parsed.output) {
    writeOutputFileSafe(parsed.output, finalOut);
  } else if (finalOut) {
    stdout.write(finalOut);
  }
  return 0;
}

export async function handleYoutube({ parsed, handlers, stdin, stdout, stderr, signal }) {
  const urlArg = parsed.positionals[0]?.trim() || '';
  if (!urlArg) {
    throw usageError('YouTube URL is required. Usage: gemini-app youtube <url> [prompt...]');
  }
  const positionalPrompt = parsed.positionals.slice(1).join(' ').trim();
  const pipedPrompt = (await readPipedStdin(stdin, MAX_STDIN_SEARCH_BYTES, { signal })).trim();
  const prompt = positionalPrompt && pipedPrompt
    ? `${positionalPrompt}\n\n${pipedPrompt}`
    : positionalPrompt || pipedPrompt;
  const system = parsed.systemFile !== undefined
    ? readRegularFileBounded(parsed.systemFile, MAX_SYSTEM_FILE_BYTES, 'System prompt file')
    : parsed.system;
  const thinkingLevel = parsed.thinking !== undefined ? parseThinkingArg(parsed.thinking) : undefined;

  const result = await handlers.runGeminiYoutube(
    {
      url: urlArg,
      ...(prompt ? { prompt } : {}),
      ...(parsed.model !== undefined ? { model: parsed.model } : {}),
      ...(thinkingLevel !== undefined ? { thinking_level: thinkingLevel } : {}),
      ...(system !== undefined ? { system } : {}),
    },
    {
      signal,
      timeoutMs: parsed.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
    },
  );

  if (result.incomplete) {
    const msg = `YouTube response incomplete${result.incompleteReason ? ` (${result.incompleteReason})` : ''}`;
    if (parsed.json) {
      stderr.write(
        JSON.stringify({
          ok: false,
          code: result.incompleteReason || 'INCOMPLETE_RESPONSE',
          error: msg,
          model: result.model,
          partialContent: result.content,
        }) + '\n',
      );
    } else {
      stderr.write(`Error: ${msg}\n`);
    }
    return 1;
  }

  if (parsed.json) {
    const jsonOut =
      JSON.stringify(
        {
          ok: true,
          model: result.model,
          content: result.content,
          ...(result.nativeYoutube ? { native_youtube: result.nativeYoutube } : {}),
          ...(result.usage ? { usage: result.usage } : {}),
        },
        null,
        2,
      ) + '\n';
    if (parsed.output) {
      writeOutputFileSafe(parsed.output, jsonOut);
    } else {
      stdout.write(jsonOut);
    }
    return 0;
  }

  const rendered = result.content || '';
  const finalOut = rendered && !rendered.endsWith('\n') ? `${rendered}\n` : rendered;
  if (parsed.output) {
    writeOutputFileSafe(parsed.output, finalOut);
  } else if (finalOut) {
    stdout.write(finalOut);
  }
  return 0;
}
