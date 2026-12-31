import * as protocol from "../native-provider.mjs";
import { fault } from "./state.mjs";
import {
  errorPayload,
  json,
  readJson,
  effectiveImageGenMaxRefs,
  effectiveMaxImages,
  effectiveVideoGenMaxRefs,
} from "./http-utils.mjs";
import {
  formatUnsupportedNativeToolGuidance,
  isUnsupportedNativeToolError,
  normalizeNativeToolReportReason,
} from "./native-tool-guidance.mjs";
import {
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  buildMcpToolDefinitions,
  createMcpDispatcher,
  createCaptureResponse,
  normalizeAskGeminiArgs,
  normalizeGeminiSearchArgs,
  normalizeGeminiYoutubeArgs,
  normalizeGeminiGenerateImageArgs,
  normalizeGeminiGenerateMusicArgs,
  normalizeGeminiGenerateVideoArgs,
  formatMcpCitationsMarkdown,
  buildGatewayPoolQuotaSummary,
  formatGatewayPoolQuotaText,
  jsonRpcError,
} from "./mcp-core.mjs";
import {
  MAX_IMAGE_GEN_PROMPT_BYTES,
  MAX_HTTP_MCP_INLINE_IMAGE_BYTES,
} from "./native-image-generation.mjs";
import {
  MAX_MUSIC_GEN_PROMPT_BYTES,
  MAX_HTTP_MCP_INLINE_MUSIC_BYTES,
  MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES,
} from "./native-music-generation.mjs";
import {
  MAX_VIDEO_GEN_PROMPT_BYTES,
  MAX_HTTP_MCP_INLINE_VIDEO_BYTES,
} from "./native-video-generation.mjs";

export function createMcpHttpHandler({
  store,
  accounts,
  pool,
  security,
  admission,
  overview,
  quotaSummaryContext,
  packageVersion,
  execute,
  executeImageGeneration,
  executeMusicGeneration,
  executeVideoGeneration,
  state,
}) {
  return async function handleMcpHttp(req, res, { url, adminAllowedOrigins, bodyBudget }) {
    // DNS-rebinding defense per MCP Streamable HTTP spec: allow absent Origin
    // (native CLI/HTTP clients), reject untrusted browser Origins.
    const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    if (originHeader && !adminAllowedOrigins.has(originHeader)) {
      throw fault("ORIGIN_REJECTED", 403);
    }
    const owner = security.apiOwner(req);
    if (store.settings().mcpEnabled === false) {
      throw fault("MCP_DISABLED", 403);
    }
    if (url.search) throw fault("UNSUPPORTED_QUERY_PARAMETER");
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return json(res, errorPayload(fault("METHOD_NOT_ALLOWED", 405)), 405);
    }
    const mcpProtoHeader = typeof req.headers["mcp-protocol-version"] === "string"
      ? req.headers["mcp-protocol-version"].trim()
      : "";
    if (mcpProtoHeader && !SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(mcpProtoHeader)) {
      return json(res, errorPayload(fault("UNSUPPORTED_MCP_PROTOCOL_VERSION", 400)), 400);
    }
    let rpcMessage;
    try {
      rpcMessage = await readJson(req, store.settings().maxBodyBytes, { distinguishNonObject: true, budget: bodyBudget });
    } catch (err) {
      if (err?.code === "INVALID_JSON") {
        return json(res, jsonRpcError(null, -32700, "Parse error"), 200);
      }
      if (err?.code === "INVALID_REQUEST") {
        return json(res, jsonRpcError(null, -32600, "Invalid Request"), 200);
      }
      throw err;
    }
    if (req.aborted || res.destroyed) return;
    const rawMcpBytes = typeof rpcMessage?.__promptBytes === "number" ? rpcMessage.__promptBytes : 0;
    const assertMcpPromptLimit = () => {
      const limit = store.settings().maxPromptBytes;
      if (limit > 0 && rawMcpBytes > limit) {
        throw Object.assign(
          new Error(`MCP request body (${rawMcpBytes} bytes) exceeds maxPromptBytes (${limit} bytes)`),
          { code: "PROMPT_SIZE_LIMIT", status: 413 },
        );
      }
    };
    const runGatewayChatTool = async (chatPayload, signal) => {
      const capture = createCaptureResponse();
      const onAbort = () => capture.destroy();
      signal?.addEventListener("abort", onAbort, { once: true });
      const serialized = JSON.stringify(chatPayload);
      const payloadWithBytes = { ...chatPayload, stream: false };
      const payloadBytes = Math.max(rawMcpBytes, Buffer.byteLength(serialized, "utf8"));
      Object.defineProperty(payloadWithBytes, "__promptBytes", {
        value: payloadBytes,
        enumerable: false,
        configurable: true,
      });
      let admissionGrant = null;
      try {
        if (admission.enabled()) {
          admissionGrant = await admission.acquire({
            owner,
            model: chatPayload.model ?? "gemini-neon",
            rawBytes: payloadBytes,
            req,
            res,
            signal,
            maxWaitMs: store.settings().timeoutMs,
          });
        }
        // /mcp is a stateless tool RPC: it must not join the caller's chat session
        // record. A header-derived identity would let ask_gemini overwrite chat
        // affinity / lastFailure, extend the session TTL, and (with queueing on)
        // record a failover event against a reservation that never used the affinity.
        // An empty identity keeps pool.run on its ephemeral, unkeyed session.
        await execute(req, capture, payloadWithBytes, {
          owner,
          route: "chat",
          mcp: true,
          admissionGrant,
          identity: { sessionId: undefined, source: "mcp" },
        });
        admissionGrant = null;
      } finally {
        admissionGrant?.release();
        signal?.removeEventListener("abort", onAbort);
      }
      const rawText = capture.bodyText();
      const parsed = rawText ? JSON.parse(rawText) : null;
      if (capture.statusCode >= 400) {
        const code = parsed?.error?.code || `GATEWAY_HTTP_${capture.statusCode}`;
        const msg = parsed?.error?.message || `Gateway returned HTTP ${capture.statusCode}`;
        const nativeToolReportReason =
          code === "UNSUPPORTED_NATIVE_TOOL_REPORT"
            ? normalizeNativeToolReportReason(parsed?.error?.native_tool_report_reason)
            : null;
        throw Object.assign(new Error(msg), {
          code,
          status: capture.statusCode,
          ...(nativeToolReportReason ? { nativeToolReportReason } : {}),
        });
      }
      const msg = parsed?.choices?.[0]?.message;
      const incomplete = parsed?.status === "incomplete" || Boolean(parsed?.error);
      return {
        content: typeof msg?.content === "string" ? msg.content : "",
        model: parsed?.model || chatPayload.model,
        annotations: Array.isArray(msg?.annotations) ? msg.annotations : [],
        nativeSearch: parsed?.native_search ?? null,
        nativeYoutube: parsed?.native_youtube ?? null,
        usage: parsed?.usage ?? null,
        incomplete,
        incompleteReason: parsed?.error?.code || parsed?.incomplete_details?.reason || null,
      };
    };
    let mcpShutdownError = null;
    let mcpNonRetryable = false;
    const gatewayMcpTools = {
      tools: buildMcpToolDefinitions({
        allowLocalImagePaths: false,
        models: protocol.NATIVE_MODELS,
        includeYoutube: store.settings().nativeYoutubeEnabled === true,
      }),
      async callTool(name, args, { signal }) {
        try {
          if (name === "ask_gemini") {
            assertMcpPromptLimit();
            if (state.getActive() >= store.settings().maxConcurrent && (!admission.enabled() || !admission.canAcceptMore(rawMcpBytes))) throw fault("GATEWAY_BUSY", 429);
            const chatPayload = normalizeAskGeminiArgs(args, {
              allowedModels: protocol.NATIVE_MODELS,
              deferInlineDecode: true,
            });
            const result = await runGatewayChatTool(chatPayload, signal);
            const text = result.content || "(empty response)";
            if (result.incomplete) {
              return {
                isError: true,
                content: [{ type: "text", text: `[INCOMPLETE${result.incompleteReason ? `: ${result.incompleteReason}` : ""}] ${text}` }],
                _meta: { model: result.model, incomplete: true, ...(result.usage ? { usage: result.usage } : {}) },
              };
            }
            return {
              content: [{ type: "text", text }],
              _meta: {
                model: result.model,
                ...(result.usage ? { usage: result.usage } : {}),
              },
            };
          }
          if (name === "gemini_search") {
            assertMcpPromptLimit();
            if (state.getActive() >= store.settings().maxConcurrent && (!admission.enabled() || !admission.canAcceptMore(rawMcpBytes))) throw fault("GATEWAY_BUSY", 429);
            const chatPayload = normalizeGeminiSearchArgs(args);
            const result = await runGatewayChatTool(chatPayload, signal);
            const sourcesMd = formatMcpCitationsMarkdown(result.annotations);
            const text = (result.content || "(empty response)") + sourcesMd;
            if (result.incomplete) {
              return {
                isError: true,
                content: [{ type: "text", text: `[INCOMPLETE${result.incompleteReason ? `: ${result.incompleteReason}` : ""}] ${text}` }],
                _meta: { model: result.model, incomplete: true, citations: result.annotations.length },
              };
            }
            return {
              content: [{ type: "text", text }],
              _meta: {
                model: result.model,
                citations: result.annotations.length,
                ...(typeof result.nativeSearch?.grounding_verified === "boolean"
                  ? { grounding_verified: result.nativeSearch.grounding_verified }
                  : {}),
                ...(result.usage ? { usage: result.usage } : {}),
              },
            };
          }
          if (name === "gemini_youtube") {
            if (store.settings().nativeYoutubeEnabled !== true) {
              throw fault("NATIVE_YOUTUBE_DISABLED", 403);
            }
            assertMcpPromptLimit();
            if (state.getActive() >= store.settings().maxConcurrent && (!admission.enabled() || !admission.canAcceptMore(rawMcpBytes))) throw fault("GATEWAY_BUSY", 429);
            const chatPayload = normalizeGeminiYoutubeArgs(args);
            const result = await runGatewayChatTool(chatPayload, signal);
            const text = result.content || "(empty response)";
            if (result.incomplete) {
              return {
                isError: true,
                content: [{ type: "text", text: `[INCOMPLETE${result.incompleteReason ? `: ${result.incompleteReason}` : ""}] ${text}` }],
                _meta: { model: result.model, incomplete: true },
              };
            }
            return {
              content: [{ type: "text", text }],
              _meta: {
                model: result.model,
                ...(result.nativeYoutube ? { conversationCleanedUp: result.nativeYoutube.conversationCleanedUp } : {}),
                ...(result.usage ? { usage: result.usage } : {}),
              },
            };
          }
          if (name === "gemini_generate_image") {
            assertMcpPromptLimit();
            const settings = store.settings();
            const maxPromptBytes = settings.maxPromptBytes > 0
              ? Math.min(settings.maxPromptBytes, MAX_IMAGE_GEN_PROMPT_BYTES)
              : MAX_IMAGE_GEN_PROMPT_BYTES;
            const normalized = normalizeGeminiGenerateImageArgs(args, {
              allowOutputPath: false,
              maxPromptBytes,
              maxReferenceImages: effectiveImageGenMaxRefs(settings),
            });
            const result = await executeImageGeneration(req, res, null, {
              owner,
              mcp: true,
              signal,
              normalized,
            });
            const first = result.images[0];
            if (first.data.length > MAX_HTTP_MCP_INLINE_IMAGE_BYTES) {
              const err = fault("MCP_IMAGE_RESPONSE_TOO_LARGE", 502);
              err.generationCommitted = true;
              err.publicMessage = `Generated image (${first.data.length} bytes) exceeds HTTP /mcp inline delivery limit (${MAX_HTTP_MCP_INLINE_IMAGE_BYTES} bytes).`;
              throw err;
            }
            const metaLine = [
              `Generated image (${first.width}x${first.height}, ${first.mimeType}, ${first.data.length} bytes)`,
              result.attribution ? result.attribution : null,
            ].filter(Boolean).join(" | ");
            const content = [
              { type: "text", text: metaLine },
              {
                type: "image",
                data: first.data.toString("base64"),
                mimeType: first.mimeType,
              },
            ];
            return {
              content,
              _meta: {
                model: result.model,
                quality: normalized.quality,
                ...(first.downloadSource ? { downloadSource: first.downloadSource } : {}),
                mimeType: first.mimeType,
                width: first.width,
                height: first.height,
                bytes: first.data.length,
                ...(result.attribution ? { attribution: result.attribution } : {}),
              },
            };
          }
          if (name === "gemini_generate_music") {
            assertMcpPromptLimit();
            const settings = store.settings();
            const maxPromptBytes = settings.maxPromptBytes > 0
              ? Math.min(settings.maxPromptBytes, MAX_MUSIC_GEN_PROMPT_BYTES)
              : MAX_MUSIC_GEN_PROMPT_BYTES;
            const normalized = normalizeGeminiGenerateMusicArgs(args, {
              allowOutputPath: false,
              allowModel: false,
              maxPromptBytes,
            });
            const result = await executeMusicGeneration(req, res, null, {
              owner,
              mcp: true,
              signal,
              normalized,
              maxBytes: MAX_HTTP_MCP_INLINE_MUSIC_BYTES,
            });
            const first = result.tracks[0];
            if (first.data.length > MAX_HTTP_MCP_INLINE_MUSIC_BYTES) {
              const err = fault("MCP_MUSIC_RESPONSE_TOO_LARGE", 502);
              err.generationCommitted = true;
              err.publicMessage = `Generated music track (${first.data.length} bytes) exceeds HTTP /mcp inline delivery limit (${MAX_HTTP_MCP_INLINE_MUSIC_BYTES} bytes).`;
              throw err;
            }
            const durSec = first.durationMs ? `${(first.durationMs / 1000).toFixed(1)}s` : null;
            const baseMetaLine = [
              `Generated music track (${first.filename}, ${first.mimeType}, ${first.data.length} bytes${durSec ? `, ${durSec}` : ""})`,
              result.attribution ? result.attribution : null,
            ].filter(Boolean).join(" | ");
            const trackBlock = first.format === "mp3"
              ? {
                  type: "audio",
                  data: first.data.toString("base64"),
                  mimeType: first.mimeType,
                }
              : {
                  type: "resource",
                  resource: {
                    uri: `gemini-music://generated/${encodeURIComponent(first.filename)}`,
                    mimeType: first.mimeType,
                    blob: first.data.toString("base64"),
                  },
                };
            const resultMeta = {
              model: result.model,
              format: first.format,
              mimeType: first.mimeType,
              filename: first.filename,
              bytes: first.data.length,
              ...(first.durationMs ? { durationMs: first.durationMs } : {}),
              ...(result.attribution ? { attribution: result.attribution } : {}),
            };
            const trackOnlyPayload = {
              content: [{ type: "text", text: baseMetaLine }, trackBlock],
              _meta: resultMeta,
            };
            const trackOnlyBytes = Buffer.byteLength(JSON.stringify(trackOnlyPayload), "utf8");
            if (trackOnlyBytes > MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES) {
              const err = fault("MCP_MUSIC_RESPONSE_TOO_LARGE", 502);
              err.generationCommitted = true;
              err.publicMessage = `Generated music response (${trackOnlyBytes} JSON bytes) exceeds HTTP /mcp transport budget (${MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES} bytes).`;
              throw err;
            }
            const content = [...trackOnlyPayload.content];
            if (first.cover && first.cover.data.length <= MAX_HTTP_MCP_INLINE_IMAGE_BYTES) {
              const coverBlock = {
                type: "image",
                data: first.cover.data.toString("base64"),
                mimeType: first.cover.mimeType,
              };
              const withCoverBytes = Buffer.byteLength(
                JSON.stringify({ content: [...content, coverBlock], _meta: resultMeta }),
                "utf8",
              );
              if (withCoverBytes <= MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES) {
                content.push(coverBlock);
              } else {
                content[0] = {
                  type: "text",
                  text: `${baseMetaLine} (optional cover art omitted to stay within MCP response size budget)`,
                };
              }
            }
            return {
              content,
              _meta: resultMeta,
            };
          }
          if (name === "gemini_generate_video") {
            assertMcpPromptLimit();
            const settings = store.settings();
            const maxPromptBytes = settings.maxPromptBytes > 0
              ? Math.min(settings.maxPromptBytes, MAX_VIDEO_GEN_PROMPT_BYTES)
              : MAX_VIDEO_GEN_PROMPT_BYTES;
            const normalized = normalizeGeminiGenerateVideoArgs(args, {
              allowOutputPath: false,
              allowModel: false,
              maxPromptBytes,
              maxReferenceImages: effectiveVideoGenMaxRefs(settings),
              maxTotalAttachments: effectiveMaxImages(settings),
            });
            const result = await executeVideoGeneration(req, res, null, {
              owner,
              mcp: true,
              signal,
              normalized,
              maxBytes: MAX_HTTP_MCP_INLINE_VIDEO_BYTES,
            });
            const first = result.videos[0];
            if (first.data.length > MAX_HTTP_MCP_INLINE_VIDEO_BYTES) {
              const err = fault("MCP_VIDEO_RESPONSE_TOO_LARGE", 502);
              err.generationCommitted = true;
              err.publicMessage = `Generated video (${first.data.length} bytes) exceeds HTTP /mcp inline delivery limit (${MAX_HTTP_MCP_INLINE_VIDEO_BYTES} bytes).`;
              throw err;
            }
            const durSec = first.durationMs ? `${(first.durationMs / 1000).toFixed(1)}s` : null;
            const dims = first.width && first.height ? `${first.width}x${first.height}` : null;
            const baseMetaLine = [
              `Generated video (${first.filename}, ${first.mimeType}, ${first.data.length} bytes${dims ? `, ${dims}` : ""}${durSec ? `, ${durSec}` : ""})`,
              result.attribution ? result.attribution : null,
            ].filter(Boolean).join(" | ");
            const videoBlock = {
              type: "resource",
              resource: {
                uri: `gemini-video://generated/${encodeURIComponent(first.filename)}`,
                mimeType: first.mimeType,
                blob: first.data.toString("base64"),
              },
            };
            const resultMeta = {
              model: result.model,
              format: first.format,
              mimeType: first.mimeType,
              filename: first.filename,
              bytes: first.data.length,
              ...(first.width ? { width: first.width } : {}),
              ...(first.height ? { height: first.height } : {}),
              ...(first.durationMs ? { durationMs: first.durationMs } : {}),
              ...(result.attribution ? { attribution: result.attribution } : {}),
            };
            const videoOnlyPayload = {
              content: [{ type: "text", text: baseMetaLine }, videoBlock],
              _meta: resultMeta,
            };
            const envelopeBytes = (payload) => Buffer.byteLength(
              JSON.stringify({ jsonrpc: "2.0", id: rpcMessage?.id ?? null, result: payload }),
              "utf8",
            );
            const videoOnlyBytes = envelopeBytes(videoOnlyPayload);
            if (videoOnlyBytes > MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES) {
              const err = fault("MCP_VIDEO_RESPONSE_TOO_LARGE", 502);
              err.generationCommitted = true;
              err.publicMessage = `Generated video response (${videoOnlyBytes} JSON-RPC bytes) exceeds HTTP /mcp transport budget (${MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES} bytes).`;
              throw err;
            }
            const content = [...videoOnlyPayload.content];
            if (first.thumbnail && first.thumbnail.data.length <= MAX_HTTP_MCP_INLINE_IMAGE_BYTES) {
              const thumbBlock = {
                type: "image",
                data: first.thumbnail.data.toString("base64"),
                mimeType: first.thumbnail.mimeType,
              };
              const withThumbBytes = envelopeBytes({ content: [...content, thumbBlock], _meta: resultMeta });
              if (withThumbBytes <= MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES) {
                content.push(thumbBlock);
              } else {
                content[0] = {
                  type: "text",
                  text: `${baseMetaLine} (optional thumbnail omitted to stay within MCP response size budget)`,
                };
              }
            }
            return {
              content,
              _meta: resultMeta,
            };
          }
          if (name === "gemini_quota") {
            const routableModels = protocol.NATIVE_MODELS.filter((id) =>
              pool.hasEligibleAccount(id, { owner, publishedModel: id }),
            );
            const structuredContent = buildGatewayPoolQuotaSummary({
              overviewData: typeof quotaSummaryContext === "function" ? quotaSummaryContext(owner) : overview(),
              accountsList: accounts.list().filter((a) => pool.accountAllowed(a.id, owner)),
              routableModels,
            });
            const text = formatGatewayPoolQuotaText(structuredContent);
            return { content: [{ type: "text", text }], structuredContent };
          }
          return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
        } catch (err) {
          if (err?.code === "SERVER_SHUTDOWN") {
            mcpShutdownError = err;
          }
          const committed = err?.generationCommitted === true;
          const unsupportedNativeTool = isUnsupportedNativeToolError(err);
          const nonRetryable = committed || err?.retryable === false || unsupportedNativeTool;
          if (nonRetryable) {
            mcpNonRetryable = true;
          }
          const code = err?.code || "";
          const text = unsupportedNativeTool
            ? `[${code}] ${formatUnsupportedNativeToolGuidance("mcp", {
                nativeToolTurn: name !== "ask_gemini" || err?.nativeToolTurn === true,
                reportReason: code === "UNSUPPORTED_NATIVE_TOOL_REPORT" ? err?.nativeToolReportReason : null,
              })}`
            : (() => {
                const msg = err?.publicMessage || err?.message || "Tool execution failed";
                return code && !msg.includes(code) ? `[${code}] ${msg}` : msg;
              })();
          return {
            isError: true,
            content: [{ type: "text", text }],
            ...(nonRetryable
              ? { _meta: { retryable: false, ...(committed ? { generationCommitted: true } : {}) } }
              : {}),
          };
        }
      },
    };
    const mcpAbort = new AbortController();
    const onHttpClose = () => {
      if (!res.writableEnded) mcpAbort.abort(fault("CLIENT_DISCONNECTED", 499));
    };
    req.once("aborted", onHttpClose);
    res.once("close", onHttpClose);
    try {
      const dispatcher = createMcpDispatcher({
        toolHandlers: gatewayMcpTools,
        name: "gemini-app2api",
        version: packageVersion,
      });
      const rpcResponse = await dispatcher.handleMessage(rpcMessage, { signal: mcpAbort.signal });
      if (mcpShutdownError) throw mcpShutdownError;
      if (req.aborted || res.destroyed || res.writableEnded) return;
      if (rpcResponse === null) {
        res.writeHead(202);
        return res.end();
      }
      return json(res, rpcResponse, 200, mcpNonRetryable ? { "X-Should-Retry": "false" } : null);
    } finally {
      req.off("aborted", onHttpClose);
      res.off("close", onHttpClose);
    }
  };
}
