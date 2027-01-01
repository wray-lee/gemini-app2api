# Architecture Overview / 系統架構總覽

> Codebase architecture map for **`gemini-app2api`** — a zero-dependency Node.js (`>=22`) native Gemini App HTTP/2 gateway, standalone MCP server, CLI, and coding-agent extension suite.
>
> Related contracts and runbooks:
> - [API_SUPPORT.md](API_SUPPORT.md) — OpenAI (`/v1/*`), Anthropic (`/v1/messages*`), Google Gemini (`/v1beta/models/*`), and MCP (`/mcp`) gateway contract, models, and caller-owned tools
> - [COMPLETION_CONTRACT.md](COMPLETION_CONTRACT.md) — streaming delivery, partial-output completion, and zero-output failures
> - [ACCOUNT_LIFECYCLE.md](ACCOUNT_LIFECYCLE.md) — OAuth onboarding, subscription tiers, Gemini History/Memory, and quota
> - [LOCKS_AND_LIMITS.md](LOCKS_AND_LIMITS.md) & [OPERATIONS.md](OPERATIONS.md) — concurrency limits, locks, and ops

---

## 1. Top-Level Directory Map / 頂層目錄總覽

| Path | Purpose |
| :--- | :--- |
| `bin/` | CLI binary (`bin/gemini-gateway`) for starting the gateway, running `login`, and checking `status`. |
| `src/` | Core HTTP gateway (`src/gateway/`), OpenAI / Anthropic / Google Gemini `/v1beta` contract normalization, `NativeDirectProvider`, shared schemas/codecs, and Admin Console V2 (`src/admin-v2/`). |
| `native-wire/` | Pure protobuf framing, Robin `ROBINRequestMetadata` / `ClientGenerate` codecs, caller-tool schema wire codec, and OAuth PKCE loopback. |
| `extensions/` | Standalone zero-dependency packages and plugins sharing `src/` and `native-wire/`: `mcp/`, `cli/`, `pi/`, `opencode/`, `openclaw/`, and `antigravity/`. |
| `scripts/` | Offline/live test runners, parallel pre-release orchestrator, package builders/verifiers (`build-*-package.mjs`, `check-*-package.mjs`), and local service tooling. |
| `test/` | Offline unit/contract/integration suites (`*.test.mjs`, `*-offline.mjs`), Playwright UI E2E specs (`test/browser/`), and Python OpenAI SDK smoke (`test/sdk/`). |
| `docs/` | Public contracts, operational runbooks, architecture map, demo screenshots (`docs/assets/`), and internal engineering logs (`docs/internal/`). |

---

## 2. Core Gateway & Native Wire Architecture / 核心閘道與原生協定層

### Request Flow / 請求處理流程

```text
OpenAI / Anthropic / Google Gemini (/v1beta) Client / MCP / Coding Agent
        │
        ▼
src/gateway-server.mjs          (boot, .env, StateStore lock, bounded shutdown)
        │
        ▼
src/gateway/app.mjs             (HTTP routes, AdmissionQueue, AccountPool, ContinuationCache)
        │
        ├──► src/openai-contract.mjs      (OpenAI Chat/Responses -> normalizeChatRequest & SSE/JSON writers)
        ├──► src/anthropic-contract.mjs   (Gateway-only Anthropic /v1/messages* -> normalizeChatRequest)
        ├──► src/gemini-api-contract.mjs  (Gateway-only Google Gemini /v1beta/models/* -> normalizeChatRequest)
        │        │
        │        ▼
        ├──► src/gateway/chat-execution.mjs (Single canonical createChatExecutor().execute() pipeline)
        │        │
        │        ▼
        ├──► src/native-provider.mjs      (NativeDirectProvider: single bounded turn, prefix check, deadlines)
        │        │
        │        ▼
        └──► src/gateway/native-transport.mjs   (HTTP/2 ProcessQuery 3-frame gRPC stream & keepalive PING)
                 │
                 ├──► native-wire/robin-current.mjs        (ROBINRequestMetadata, ClientGenerate, capabilities)
                 └──► native-wire/consumer-tool-codec.mjs  (Caller-owned tool schema protobuf/JSON codec)
```

### Gateway & Wire Modules / 核心模組分工

- **`src/gateway-server.mjs`**: Product entrypoint (`npm start`). Loads local `.env` (`environment.mjs`), parses env overrides, acquires and locks `StateStore`, mounts `createGateway(...)`, and executes bounded shutdown (`closeBounded`).
- **`src/gateway/app.mjs`**: Main HTTP server (`createGateway`). Routes `/v1/chat/completions`, `/v1/responses`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1beta/models`, `/v1beta/models/{model}` (+ `:generateContent`, `:streamGenerateContent`, `:countTokens`), `/v1/models`, `/v1/images/generations`, `/v1/music/generations`, `/v1/videos/generations`, `POST /mcp`, `/health`, `/ready`, and `/admin/*` (plus `src/admin-v2/` static assets). All text/tool protocols — OpenAI (`/v1/chat/completions`, `/v1/responses`), Anthropic (`/v1/messages`), and Google Gemini (`/v1beta/models/*`) — converge into the single canonical `normalizeChatRequest` -> `createChatExecutor().execute()` (`src/gateway/chat-execution.mjs`) pipeline sharing `AdmissionQueue`, `AccountPool`, `ContinuationCache`, `RequestResumption`, and `QuotaRefreshJobs`.
- **`src/openai-contract.mjs`** & **`src/openai-response-writers.mjs`**: OpenAI v1 compatibility contract (`normalizeChatRequest`, `normalizeResponsesRequest`, `buildCanonicalPrompt`, plus re-exported `writeChatResponse`, `writeResponsesResponse`, `toChatAnnotations` from `openai-response-writers.mjs`). Defines `NATIVE_MODELS` (`gemini-neon`, `gemini-carbon`, `gemini-helium`, `gemini-auto`), `MODEL_ALIASES` (`gemini-argon -> gemini-neon`, `gemini-hydrogen -> gemini-helium`, `gemini-helium-low -> gemini-auto`, `gemini-flash-lite -> gemini-auto`), `MODEL_MODES`, `temporaryChatForMode` (temporary chat restricted to Auto/mode 6), and `native_search` / `native_youtube` thinking-level eligibility.
- **`src/anthropic-contract.mjs`**: Gateway-only Anthropic Messages API contract (`resolveAnthropicModel`, `normalizeAnthropicMessagesRequest`). Translates Anthropic `/v1/messages` & `/v1/messages/count_tokens` requests (including route-scoped `claude-*` aliases, `system` blocks, base64 images/PDFs, multi-`tool_result` turns, replayed `thinking`/`redacted_thinking`, `thinking` budgets/adaptive effort, and hashed `metadata.user_id` session identity) into `normalizeChatRequest` while keeping `/v1/models` strictly canonical.
- **`src/gemini-api-contract.mjs`**: Gateway-only Google Gemini Native REST API contract (`resolveGeminiApiModel`, `normalizeGeminiGenerateContentRequest`). Translates `/v1beta/models/*` requests (route-scoped `gemini-*pro*` -> `gemini-neon`, `gemini-*flash-lite*` -> `gemini-auto`, and `gemini-*flash*` -> `gemini-helium` aliases, `camelCase`/`snake_case` REST fields, `systemInstruction`, multimodal `inlineData`, `thinkingConfig`, `responseMimeType` + `responseSchema`/`responseJsonSchema`, replayed `thought: true` & `thoughtSignature`, recursive uppercase Google `Schema` normalization, optional-ID `functionCall`/`functionResponse` pairing, `toolConfig.functionCallingConfig`, and `tools: [{ googleSearch: {} }]` -> `native_search`) into `normalizeChatRequest` while keeping `GET /v1/models` and `GET /v1beta/models` strictly on the 4 canonical IDs.
- **`src/native-provider.mjs`**: `NativeDirectProvider` and `selectIdleDeadline` (backed by `src/gateway/native-frame.mjs`, `src/gateway/native-idle.mjs`, and `src/gateway/native-stream-buffer.mjs`). Runs a bounded native turn with no continuation retries (optional single stale-blob refresh on non-continuation turns) and no tool execution; supports owner/session-bound continuation deltas with Full Replay fallback, monotonic UTF-8 prefix verification, idle/post-complete/post-tool-error deadline priority, tool-call fence splitting, structured output validation, and passive quota capture.
- **`src/gateway/native-transport.mjs`**: `openDirectTurn` HTTP/2 transport targeting `robinfrontend-pa.googleapis.com` (`/assistant.mobile.robin.RobinService/ProcessQuery`). Packs the 3-frame gRPC request wire, enforces `MIN_CONNECT_ATTEMPT_TIMEOUT_MS` (`5000ms`) for Happy Eyeballs over VPNs, and configures HTTP/2 keepalive `PING`.
- **`native-wire/robin-current.mjs`**: Pure protobuf wire codec (`buildRequestMetadata`, `buildClientGenerate`, `GrpcMessageReader`, `frameGrpcMessage`, `decodeClientGenerateResponseFields`, `decodeContinuationResponse`, `inspectNativeToolReports`) and capability IDs for image, music, video, and client tools. Zero network, credential, or IPC I/O.
- **`native-wire/consumer-tool-codec.mjs`**: `buildConsumerToolInitial`, `TOOL_LIMITS`, `ConsumerToolError`. Pure protobuf/JSON conversion for caller-defined tool schemas and tool calls; zero tool executor or network logic.

### Gateway HTTP Surface / 閘道 HTTP 介面

| Route Group | Endpoints | Handled By |
| :--- | :--- | :--- |
| Health & Readiness | `GET /health`, `GET /ready` | `src/gateway/app.mjs`, `http-utils.mjs` |
| OpenAI Text & Tools | `GET /v1/models`, `POST /v1/chat/completions`, `POST /v1/responses` | `app.mjs`, `openai-routes.mjs`, `chat-execution.mjs`, `openai-contract.mjs`, `native-provider.mjs` |
| Anthropic Messages | `POST /v1/messages`, `POST /v1/messages/count_tokens` | `app.mjs`, `anthropic-routes.mjs`, `anthropic-delivery.mjs`, `chat-execution.mjs`, `anthropic-contract.mjs` |
| Google Gemini Native (`/v1beta`) | `GET /v1beta/models`, `GET /v1beta/models/{model}`, `POST /v1beta/models/{model}:generateContent`, `POST /v1beta/models/{model}:streamGenerateContent`, `POST /v1beta/models/{model}:countTokens` | `app.mjs`, `gemini-api-routes.mjs`, `gemini-api-delivery.mjs`, `chat-execution.mjs`, `gemini-api-contract.mjs` |
| OpenAI-Style Media | `POST /v1/images/generations`, `POST /v1/music/generations`, `POST /v1/videos/generations` | `app.mjs`, `openai-routes.mjs`, `media-execution.mjs`, `native-{image,music,video}-generation.mjs` |
| Streamable HTTP MCP | `POST /mcp` | `app.mjs`, `mcp-http.mjs`, `mcp-core.mjs` |
| Admin UI & Control API | `GET /admin/*`, `/admin/api/{login,session,logout,overview,accounts,keys,settings,prefix-cache,diagnostics,playground}` | `app.mjs`, `admin-routes.mjs`, `security.mjs`, `src/admin-v2/*` |

### Shared Root `src/` & `native-wire/` Helpers / 共用協定與格式輔助模組

| File | Role |
| :--- | :--- |
| `native-wire/protobuf.mjs` | Low-level protobuf varint, length-delimited field builders, and frame parser. |
| `native-wire/robin-assets.mjs` & `robin-video.mjs` | Native asset/video protobuf payload helpers. |
| `src/tool-protocol.mjs` | Caller-owned tool policy compilation, argument validation, and streaming fence splitter. |
| `src/prompt-tool-schema.mjs` & `src/responses-tool-namespaces.mjs` | Prompt tool limits/schema stripping and OpenAI Responses namespace normalization. |
| `src/openai-usage.mjs` | OpenAI token usage estimation and Responses usage mapping. |
| `src/image-input.mjs` & `src/image-url.mjs` | Multimodal image/audio/video/PDF input validation and safe web URL checks. |

---

## 3. Key Subsystems & File Pointers / 核心子系統與檔案定位

### Auth, OAuth, Proxy & Account Pool / 驗證、帳號池與代理

> *(Note: Auth and OAuth responsibilities are split by layer across `native-wire/`, `src/gateway/`, and per-extension `auth.js` modules; there is no `src/gateway/auth.mjs`.)*

| Area | File(s) | Key Exports / Responsibilities |
| :--- | :--- | :--- |
| OAuth Loopback | `native-wire/oauth-loopback.mjs` | `startLoopbackLogin` (PKCE loopback server), `refreshNativeCredential`. |
| OAuth Defaults & ID | `src/gateway/oauth-client-defaults.mjs`, `src/gateway/oauth-identity.mjs`, `src/gateway/oauth-login-policy.mjs` | Default OAuth client profile, `identifyGoogleAccount`, `validateIdentity`, canonical OAuth login error mapping & three-state granted-scope policy. |
| CLI Login & Terms | `src/gateway/cli-login.mjs`, `src/gateway/terms.mjs` | `runCliLogin` (live/offline login), Google main Terms acceptance RPC. |
| Gateway Auth & State | `src/gateway/security.mjs`, `src/gateway/state.mjs`, `src/gateway/settings-schema.mjs`, `src/gateway/environment.mjs` | Admin session/CSRF/API key auth (`Security`), `StateStore` persistence & Win32 locking/ACLs, Gateway settings schema & env parsers, `.env` loader. |
| Accounts & Pool | `src/gateway/accounts.mjs`, `src/gateway/pool.mjs` | `Accounts` store; `AccountPool` sticky routing, `classifyFailure`, `planRetry`, downgrade backoff (`4s`/`9s`). |
| Routing & Admission | `src/gateway/routing-policy.mjs`, `src/gateway/admission-queue.mjs` | Account routing policy parsing; bounded `AdmissionQueue` & socket caps. |
| Subscription | `src/gateway/subscription.mjs`, `src/gateway/subscription-transport.mjs` | `decodeSubscription`, tier model exclusions (`free`/`plus`/`pro`/`ultra`), `GetUserStatus` & History/Memory/Watermark RPCs. |
| Quota & Failover | `src/gateway/quota.mjs`, `src/gateway/quota-transport.mjs`, `src/gateway/quota-failover.mjs`, `src/gateway/quota-refresh-jobs.mjs` | `decodeUsageInfo`, `decodePassiveQuota`, `mergeQuotaObservation`, `GetUsageInfo`, quota downgrade classification, background refresh jobs. |
| Outbound Proxy | `src/gateway/outbound-proxy.mjs` | `resolveOutboundProxy`, `createConnectTunnel`, `connectHttp2`, `fetchWithProxy`, `resolveOutboundUserAgent`. |

### Prefix Cache & Continuation / 前綴快取與續接

- **`src/gateway/continuation-cache.mjs`**: `ContinuationCache` (bounded LRU with per-owner caps, idle/max-age TTLs, and max turns per conversation) and `buildContinuationPlan` (matches exact canonical prompt prefixes to reuse upstream conversation state and send delta turns; cleanly bypasses on mismatch).
- **`src/gateway/continuation-prompt.mjs`**: `buildDeltaProjection` (projects delta user/tool messages and validated inline image attachments from `CANONICAL_BUILT` with zero re-decoding, re-numbering markers from `1` to match `Query.attachments`; keeps remote URLs and non-image media on safe Full Replay + seed).
- **`src/gateway/continuation-turn.mjs`**: `createContinuationTurn`, `continuationProviderOptions`, and pre-output fallback code sets (`GATEWAY_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES`, `PLUGIN_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES`) enabling safe fallback to full-history replay when a continued turn fails before emitting output.
- **`src/gateway/request-identity.mjs`**: `resolveSessionIdentity` (derives isolated owner/session keys from request headers and API key credentials) and `describeRequest`.

### Media, Native Tools & Reliability / 多媒體、原生工具與容錯

- **Native Media Generation & Attachments**:
  - `src/gateway/native-image-generation.mjs`: Nano Banana image generation & editing (`runNativeImageGeneration`, reference image limits, quality routing, download validation).
  - `src/gateway/native-music-generation.mjs`: Lyria 3.5 music generation (`runNativeMusicGeneration`, `mp3`/`mp4` formats, bounded downloads).
  - `src/gateway/native-video-generation.mjs` (`native-video-{contract,download,poll,start}.mjs`): Veo video/GIF generation (`runNativeVideoGeneration`, `16:9`/`9:16`, `mp4`/`gif`, Phase-1 streaming start, async `GetConversationTurn` polling via `pollNativeVideoTurn`, and bounded MP4/GIF downloads).
  - `src/gateway/native-media-turn.mjs`, `src/gateway/image-upload.mjs`, `src/gateway/image-download.mjs`, `src/gateway/contribution-media-download.mjs`: Media turn diagnostics, upstream image upload/blob cache, and SSRF-safe media downloads.
- **Native Search, YouTube & Cleanup**:
  - `src/gateway/native-search-diagnostic.mjs`: `runNativeSearchDiagnostic` and `runNativeToolTurn` (executes `native_search` and `native_youtube` tool turns).
  - `src/gateway/native-search-citations.mjs`, `src/gateway/native-search-metadata.mjs`, `src/gateway/native-diagnostic.mjs`, `src/gateway/native-evidence.mjs`, `src/gateway/native-tool-guidance.mjs`: Citation extraction, metadata, safe diagnostics, non-PII native evidence, and shared per-surface follow-up guidance / non-retryable classification for upstream native-tool rejections (`UNSUPPORTED_NATIVE_TOOL_REPORT` / `EVENT`).
  - `src/gateway/native-conversation-cleanup.mjs`: `deleteNativeConversation`, `listNativeConversationsPage` / `listAllNativeConversations` (`ListConversations` RPC), and `clearAllNativeConversations` human-only account wipe helper.
  - `src/gateway/conversation-auto-cleanup.mjs`: `createConversationAutoCleanup` request-triggered auto-delete queue (default ON, zero background timers/daemons; sweeps retired/evicted, uncached, failed, or aborted conversations on incoming requests/turn completions).

### Recovery, Delivery, Telemetry & Shared Gateway Core / 容錯、交付、遙測與共用核心

| File(s) | Role |
| :--- | :--- |
| `src/gateway/automatic-recovery.mjs`, `output-recovery.mjs` | Tool/empty-response recovery rules (`TOOL_ERRORS`, `inspectNativeOutput`, `canCompleteInterruptedOutput`). |
| `src/gateway/soft-error.mjs`, `structured-output.mjs` | Soft-error detection (`softErrorReason`) and JSON Schema `response_format` / `text.format` validation. |
| `src/gateway/chat-execution.mjs`, `response-delivery.mjs`, `anthropic-delivery.mjs`, `gemini-api-delivery.mjs`, `request-resumption.mjs`, `request-timings.mjs` | Shared canonical chat executor (`createChatExecutor`), OpenAI, Anthropic & Google Gemini `/v1beta` SSE/JSON-array/JSON stream delivery (`createResponseDelivery`, `createAnthropicDelivery`, `createGeminiDelivery`, `classifyInterruptEnding`), `RequestResumption`, and per-attempt timing metrics. |
| `src/gateway/native-frame.mjs`, `native-idle.mjs`, `native-stream-buffer.mjs` | Native frame/continuation-handle decoding, turn idle/post-complete deadline scheduling, and bounded live/thought stream buffers supporting `src/native-provider.mjs`. |
| `src/gateway/native-response-limits.mjs`, `native-unary.mjs`, `provider-state.mjs` | Native frame/ID bounds, `robinUnary` RPC helper, and account-level model attribution/subscription eligibility (`modelState`, `modelRoutingAllowed`). |
| `src/gateway/model-telemetry.mjs`, `diagnostics-bundle.mjs`, `mcp-core.mjs`, `mcp-tools-schema.mjs`, `mcp-tool-args.mjs`, `mcp-quota-summary.mjs`, `update-check.mjs` | `ModelTelemetry` counters, strictly redacted `/admin/api/diagnostics` snapshot builder (`buildSanitizedDiagnosticsSnapshot`), shared MCP JSON-RPC dispatcher (`createMcpDispatcher`), tool schemas, arg normalizers, pool quota summaries, and non-blocking `notifyUpdate`. |

### Admin Console V2 / 管理後台 V2

- **`src/admin-v2/`** (`index.html`, `i18n.js`, `state.js`, `demo.js`, `account-privacy.js`, `account-cards.js`, `accounts.js`, `requests.js`, `views.js`, `app.js`, `styles.css`, `logo.png`): Zero-build static SPA using native browser ES modules served by the gateway at `/admin/` (standalone offline preview via `npm run preview:admin` / `test/browser/server.mjs`). Organizes daily workflows across Accounts (compact 3-row cards in `account-cards.js`, privacy/subscription controls in `account-privacy.js`, drawer/pool orchestrator in `accounts.js`), Access/Keys, Request Explorer & redacted bug-report export (`requests.js`), and Playground/Diagnostics with EN / `zh-HK` / `zh-CN` i18n and dark/light themes.

---

## 4. Extensions Map / 擴充套件與客戶端整合

### `extensions/mcp/` (`mcp-gemini-app`)

Standalone zero-dependency stdio MCP server, Gateway Mode client, and Antigravity bridge:

| Module(s) | Role |
| :--- | :--- |
| `cli.js`, `server.js` | CLI entry (`serve`, `login`/`status`/`quota`/`proxy`/`antigravity-routing`) & stdio JSON-RPC server (`DEFAULT_MAX_CONCURRENT_REQUESTS = 8`). |
| `tools.js`, `tools-definitions.js` | Top-level MCP tool coordinator, route/gateway client helpers, tool definitions, and public exports. |
| `tools-chat.js`, `tools-media.js`, `tools-account.js` | Dedicated handlers for chat/search/YouTube (`ask_gemini`, `gemini_search`, `gemini_youtube`), media (`gemini_generate_{image,music,video}`), and account/quota (`gemini_quota`, `gemini_account`). |
| `tools-attachments.js` | Local image, audio, video, and PDF attachment validation, MIME detection, and payload limits. |
| `tools-privacy.js`, `tools-conversations.js`, `tools-antigravity.js`, `tools-account-ui.js` | App-only UI actions for Gemini History/Memory CAS toggles, Clear ALL conversations, Antigravity Gateway/Direct Bridge routing, and the MCP App action dispatcher. |
| `account-app.js`, `account-app-{runtime,state,actions,views-antigravity,views-cards,main}.js`, `account-app-i18n.js`, `account-app-styles.js` | Interactive MCP App (`ui://gemini-app/account.html`) HTML assembler, modular client script fragments, CSS, and trilingual i18n (`en`, `zh-HK`, `zh-CN`). |
| `direct-bridge.js`, `direct-bridge-config.js`, `direct-bridge-quota.js` | Loopback OpenAI-compatible HTTP bridge (`mcp-gemini-app proxy`, default `127.0.0.1:49690`) for Direct OAuth Antigravity routing, with `0600` atomic bridge config (`direct-bridge.json`), bearer auth, `/health` probing, and RAM-only per-mode quota cooldown/probe controller (`direct-bridge-quota.js`). |
| `direct-bridge-supervisor.js` | In-process lifecycle supervisor for the Direct OpenAI Bridge: single-flight startup, leader/follower handoff across MCP windows, and clean shutdown without child processes. |
| `antigravity-routing.js`, `antigravity-routing-io.js`, `antigravity-routing-models.js` | Transactional `~/.gemini/config/config.json` manager (`gateway` & `models` keys only) supporting Gateway and Direct Bridge (`enable --direct`) targets with `O_NOFOLLOW`/symlink guards, cross-process locking, HTTPS/loopback validation, and MDM/env override checks. |
| `gateway-client.js` | HTTP client for Gateway Connection Mode (`/v1/*` + optional `POST /mcp`). |
| `settings.js`, `auth.js`, `auth-{store,account-ops,login}.js` | Profile-scoped feature/worker settings (`0600` atomic store) and modular OAuth loopback/token/terms/inode-store manager. |

### CLI, Coding-Agent & Antigravity Extensions / 命令列與代理整合套件

| Package / Path | Files | Role |
| :--- | :--- | :--- |
| `extensions/cli/` (`gemini-app-cli`) | `cli.js`, `cli-args.js`, `cli-io.js`, `commands-{account,text,media}.js`, `readonly-tools.js` | Non-interactive CLI (`ask`, `search`, `image`, `music`, `video`, `quota`, `models`) with JSON Schema outputs and opt-in sandboxed `read`/`grep`/`find`/`ls`. |
| `extensions/pi/` (`pi-gemini-app`) | `index.js`, `provider.js`, `auth.js`, `stream.js`, `stream-{support,credentials,blocks}.js`, `transcript.js` | In-process Pi coding-agent provider over direct HTTP/2. |
| `extensions/opencode/` (`opencode-gemini-app`) | `index.js`, `plugin.js`, `server.js`, `account-state.js`, `auth.js`, `fetch.js`, `fetch-{http,cleanup,sse}.js`, `media.js`, `models.js`, `icon.js`, `v2.js`, `v2-{bridge,oauth}.js`, `package.json` (+ root `magpie-plugin.json`) | Dual-compatible OpenCode V2/V1 and Magpie provider plugin with account-scoped tier/runtime isolation, loopback V2 bridge, Magpie effort headers, and monorepo discovery. |
| `extensions/openclaw/` (`openclaw-gemini-app`) | `index.js`, `auth.js`, `models.js`, `stream.js`, `usage.js`, `openclaw.plugin.json` | OpenClaw provider plugin reusing `pi/stream.js` and `src/gateway/`. |
| `extensions/antigravity/` (`agy-gemini-app`) | `plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, `agents/gemini-app-worker.md`, `assets/logo.png` | Antigravity IDE/App plugin manifest, MCP bridge wiring, routing rules, and worker subagent definition. |

---

## 5. Packaging, Invariants & Test Groups / 打包、安全不變量與測試分組

### Extension Packaging & Zero-`child_process` Invariant / 套件打包與安全不變量

- **Builders & Checkers**: Each npm-published package (`gateway`, `cli`, `mcp`, `openclaw`, `opencode`, `pi`) uses `scripts/build-<name>-package.mjs` and `scripts/check-<name>-package.mjs` backed by `scripts/lib/package-builder.mjs`, `scripts/js-module-scanner.mjs`, and `scripts/release-files.mjs`. All 5 extensions enforce zero `child_process` imports; the Gateway package explicitly allowlists `src/gateway/state.mjs` alone for kernel/PID state-lock checks.
- **Runtime Closure & Forbidden Modules**: `traceZeroDepRuntimeClosure` and `scanEcmaModule` statically trace every import from the package entrypoint, enforce zero external npm `dependencies`, reject symlinks, strip build markers before `npm pack`, and enforce `DEFAULT_FORBIDDEN_MODULES` — banning `node:child_process`, `child_process`, `node:worker_threads`, `node:vm`, `node:module`, and `node:inspector` in published extension runtime closures.

### Test Groups / 測試分組

| Group | Command | Scope & Runner |
| :--- | :--- | :--- |
| Fast Current-Contract | `npm run test:current-contract` | 6 focused offline contract checks (`scripts/run-current-contract.mjs`). |
| Offline Product Suite | `npm test` / `npm run test:product` | Reviewed isolated offline product test files with synthetic upstreams (`scripts/run-offline-product.mjs`, listed in `scripts/offline-product-tests.mjs`). |
| Admin UI & Browser | `npm run test:admin`, `npm run test:browser` | Admin V2 static & 4-protocol surface checks (`test/admin-v2-static-*.test.mjs`, `test/admin-v2-protocol-surface.test.mjs`) & Playwright E2E specs (`test/browser/*.spec.mjs`). |
| Python SDK Smoke | `npm run test:python` | Python OpenAI SDK compatibility check (`scripts/sdk-smoke.mjs` -> `test/sdk/smoke.py`). |
| Release Package Checks | `npm run test:release` | Runs `check-release` + all 6 `check-*-package` (`gateway`, `pi`, `openclaw`, `mcp`, `opencode`, `cli`) pack/unpack/smoke checks in parallel (`scripts/run-parallel.mjs --release`). |
| Full Pre-Release | `npm run test:prerelease` (`:nodocker`) | Parallel run of runner self-check, `test:current-contract`, `test:product`, `test:browser`, `test:python`, `test:release`, and `docker-build+smoke`. |
| Live Upstream (Opt-In) | `npm run test:live` | Real upstream account acceptance (`scripts/live-acceptance.mjs`); explicit opt-in only, never in offline CI. |

---

## 6. Quick Lookup: Where to Look for X / 快速索引

| Task / Question | Primary File(s) |
| :--- | :--- |
| Add/update a model ID, alias, mode, or thinking level | `src/openai-contract.mjs` (`NATIVE_MODELS`, `MODEL_MODES`, `MODEL_ALIASES`) |
| Adjust `/v1/chat/completions` or `/v1/responses` parsing/SSE | `src/openai-contract.mjs`, `src/gateway/app.mjs`, `src/gateway/response-delivery.mjs` |
| Adjust Anthropic `/v1/messages` or `/v1/messages/count_tokens` parsing/SSE | `src/anthropic-contract.mjs`, `src/gateway/anthropic-routes.mjs`, `src/gateway/anthropic-delivery.mjs` |
| Adjust Google Gemini `/v1beta/models/*` parsing, tool `Schema` conversion, or `?alt=sse`/JSON-array streaming | `src/gemini-api-contract.mjs`, `src/gateway/gemini-api-routes.mjs`, `src/gateway/gemini-api-delivery.mjs` |
| Debug native HTTP/2 framing, keepalive PING, or `ProcessQuery` wire | `src/gateway/native-transport.mjs`, `native-wire/robin-current.mjs` |
| Debug turn deadlines, partial output, or non-monotonic guards | `src/native-provider.mjs`, `src/gateway/native-frame.mjs`, `native-idle.mjs`, `native-stream-buffer.mjs` |
| Change caller-defined tool schema validation or fence splitting | `native-wire/consumer-tool-codec.mjs`, `src/tool-protocol.mjs`, `src/prompt-tool-schema.mjs` |
| Modify OAuth loopback login, token refresh, or Terms acceptance | `native-wire/oauth-loopback.mjs`, `src/gateway/cli-login.mjs`, `src/gateway/terms.mjs` |
| Adjust multi-account sticky sessions, cooldowns, or tier failover | `src/gateway/pool.mjs`, `src/gateway/quota-failover.mjs`, `src/gateway/subscription.mjs` |
| Debug outbound HTTP/HTTPS/SOCKS proxy or `User-Agent` | `src/gateway/outbound-proxy.mjs` |
| Inspect prefix-cache hit/miss, eviction, or pre-output fallback | `src/gateway/continuation-cache.mjs`, `src/gateway/continuation-prompt.mjs`, `src/gateway/continuation-turn.mjs`, `src/gateway/request-identity.mjs` |
| Debug request-triggered conversation auto-delete or human-only Clear ALL | `src/gateway/conversation-auto-cleanup.mjs`, `src/gateway/native-conversation-cleanup.mjs`, `src/gateway/app.mjs` |
| Change Nano Banana image, Lyria music, or Veo video generation | `src/gateway/native-image-generation.mjs`, `native-music-generation.mjs`, `native-video-generation.mjs` |
| Update Admin Console V2 UI, i18n, or account/quota views | `src/admin-v2/index.html`, `src/admin-v2/{i18n,state,demo,account-privacy,accounts,views,app}.js`, `src/admin-v2/styles.css` |
| Modify `mcp-gemini-app` tools, MCP App UI, or Antigravity routing | `extensions/mcp/tools*.js`, `extensions/mcp/account-app*.js`, `extensions/mcp/antigravity-routing*.js` |
