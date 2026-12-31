import { EventEmitter } from 'node:events';

export {
  MAX_MCP_TOOL_IMAGES,
  buildMcpToolDefinitions,
} from './mcp-tools-schema.mjs';

export {
  MCP_THINKING_LEVEL_MAP,
  normalizeMcpThinkingLevel,
  formatMcpCitationsMarkdown,
  applyAskGeminiThinking,
  normalizeAskGeminiArgs,
  normalizeGeminiSearchArgs,
  normalizeGeminiYoutubeArgs,
  normalizeGeminiGenerateImageArgs,
  normalizeGeminiGenerateMusicArgs,
  normalizeGeminiGenerateVideoArgs,
  loadInlineOnlyImageParts,
  loadInlineOnlyVideoParts,
  loadInlineOnlyDocumentParts,
  loadInlineOnlyFileParts,
  parseInlineFileDataUrl,
} from './mcp-tool-args.mjs';

export {
  buildGatewayPoolQuotaSummary,
  formatGatewayPoolQuotaText,
  formatGatewayPoolQuotaSummary,
} from './mcp-quota-summary.mjs';

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
export const DEFAULT_MCP_PROTOCOL_VERSION = SUPPORTED_MCP_PROTOCOL_VERSIONS[0];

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
