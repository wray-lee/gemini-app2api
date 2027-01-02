# Changelog

Release notes for Gemini App2API.

## 1.26.1 — 2027-01-02

### Media Tool Allowlist (#98), UTF-8 Streaming Tail Holdback (#102), and Zero-Progress Timeout Failover (#100) (`gemini-app2api@1.26.1`, `pi-gemini-app@0.1.44`, `openclaw-gemini-app@0.1.39`, `opencode-gemini-app@0.1.38`, `mcp-gemini-app@0.2.12`, `gemini-app-cli@0.1.28`, `agy-gemini-app@0.3.10`)

- **Media Tool Report Allowlist & Single Source of Truth (Fixes #98 — thanks `@wray-lee`)** (`native-wire/{robin-current,robin-video}.mjs`, `src/gateway/{native-media-turn,native-image-generation,native-music-generation}.mjs`):
  - Allowed native `image_generation_tool` on `image_generation`, `music_generation_tool` on `music_generation`, and `video_generation_tool` on `video_generation` (exporting `VIDEO_TOOL_IDS` once from `native-wire/robin-current.mjs` and importing it in `native-wire/robin-video.mjs`), eliminating false `502 UNSUPPORTED_NATIVE_TOOL_REPORT` failures on Nano Banana image-to-image and media turns.
  - Narrowed `requiresImage` in `checkMediaTools` specifically to provisional `data_analysis_tool` reports so legitimate image/music safety refusals still fall through to `422` without premature commit, and passed cumulative `hasAsset` state across multi-frame asset/completion delivery while keeping foreign modes, `mutatingOpStarted=1`, and final `data_analysis_tool` strictly fail-closed.
- **UTF-8 Byte-Counted Streaming Tail Holdback (Fixes #102 — thanks `@wray-lee`)** (`src/gateway/native-stream-buffer.mjs`, `src/native-provider.mjs`):
  - Added a monotonic UTF-8 byte-counted tail cushion (`512B` above `2 KiB`, `1024B` at `8 KiB`, `2048B` at `24 KiB`) inside `createLiveStreamBuffer` so late same-ID upstream tail revisions rebase silently across English, CJK, and emoji streams without triggering `502 NON_MONOTONIC_NATIVE_RESPONSE`.
  - Preserved the exact `>2048`-byte (`2049B`) commit boundary for both Gateway and OpenCode, guarded multi-byte UTF-8 / UTF-16 surrogate boundaries from splitting or dropping below commit, and gated interrupted flush on `releaseTail: snapshotAccepted` so rejected non-monotonic/wrong-ID drafts never leak held tail bytes.
- **Zero-Progress Upstream Timeout Failover Without Truncating Active Thinking Turns (Fixes #100 — thanks `@wray-lee`)** (`src/gateway/{native-idle,automatic-recovery,pool,chat-execution}.mjs`, `src/native-provider.mjs`):
  - Added an attempt-0 pre-progress watchdog (`min(60s, budget/2)` when `budget >= 20s` and a real retry path exists) that cancels silent zero-progress hangs early and disarms immediately upon any upstream text, thinking (`nativeThoughtBytes` / `nativeShareableTextBytes`), tool status, or structured output — keeping legitimate 130–170s deep-thinking turns completely uninterrupted.
  - Classified verified zero-progress `504 NATIVE_TURN_TIMEOUT` (`hadGenerationProgress === false`, clean `open`/`read` evidence, neither `requestDeadlineExceeded` nor full `turnDeadlineExceeded`) as retryable `'transport'`/`'transient'` in `automaticRecoveryKind` and `AccountPool`, bounded by remaining `deadlineAt` headroom so stalled HTTP/2 connects (`connectTimeoutMs`) and silent attempt-0 hangs fail over cleanly without doubling full `timeoutMs` on standalone extensions.

## 1.26.0 — 2027-01-01

### Optional Per-Account Routing Priority (#96) and Verified Media Watermark Toggle (`enable_visible_watermark`) + Model Training Guidance (#97) (`gemini-app2api@1.26.0`, `mcp-gemini-app@0.2.11`, `agy-gemini-app@0.3.9`; unchanged extensions stay at their existing versions)

- **Optional Per-Account Routing Priority Across Gateway & Admin Panel V2 (Partially fixes #96 — thanks `@kosmo888`)** (`src/gateway/{routing-policy,state,accounts,pool,admin-routes}.mjs`, `src/admin-v2/{state,account-privacy,account-cards,accounts,demo,styles}.{js,css}`, `docs/OPERATIONS.md`):
  - Added optional signed integer `priority` (`-100..100`, default `0`, omitted from `state.json` when `0` to keep `version: 1` 100% backward-compatible and fail closed with `503 INVALID_STATE` on corrupt disk values) configurable via `PATCH /admin/api/accounts/:id` (`{ priority: int | null }`, validated atomically with in-memory rollback on `store.save()` failure) and **Accounts → More / details → Routing priority**.
  - Updated `AccountPool.#selectAccount` precedence to `hard eligibility filters -> active sticky / prefix-cache affinity -> avoidAccountId -> highest priority band -> tier conservation -> official quota top-band -> round-robin` (with isolated per-priority cursors and zero behavior change when all accounts are `0`). Higher-priority accounts serve traffic first and automatically fall through to lower-priority backup accounts on `inFlight >= 2` saturation or pre-output failover; hard deployment (`GATEWAY_ROUTING_ACCOUNT_IDS`) and per-key (`allowedAccountIds`) allowlists remain inviolable.
  - Added compact non-zero card badges (`↑ +N` / `↓ -N`), `Priority: high → low` account sorting, and an accessible Account Drawer priority form with presets (`High +10` / `Normal 0` / `Backup -10`), custom integer input, background-refresh draft preservation, and Demo mode parity. (Probabilistic `weight` was intentionally omitted to keep pool routing deterministic alongside sticky prefix-cache affinity and quota top-band balancing.)
- **Verified Media Watermark (`enable_visible_watermark`, field `185`) Read/Write Toggle & Model Training Guidance (Partially fixes #97 — thanks `@Cis-Evo`)** (`src/gateway/{subscription-transport,accounts,admin-routes}.mjs`, `src/admin-v2/{account-privacy,demo}.js`, `extensions/mcp/{tools-privacy,tools,tools-account-ui,tools-definitions,account-app-runtime,account-app-state,account-app-actions,account-app-main,account-app-i18n}.js`, `docs/{ACCOUNT_LIFECYCLE,ARCHITECTURE}.md`, `extensions/mcp/README.md`):
  - Added verified read-only lookup and explicit confirmed toggle (`POST`/`PATCH /admin/api/accounts/:id/watermark` in Gateway, and app-UI-only `check_privacy`/`set_watermark` in `mcp-gemini-app` / Antigravity panel) for Google `RobinService` `UserPreferences` field `185` (`enable_visible_watermark`, controlling only the visible corner sparkle icon on generated images, videos, and music; invisible SynthID / C2PA watermarks remain unaffected).
  - Properly distinguishes explicit `On` (`1`), explicit `Off` (`0`), and `Default (unset)` (`null`, whose effective default varies by plan/region), supports one-click **Lock Watermark off (`N`)** batch locking in Admin Panel V2 (with live `X on · Y unset` summary breakdown and zero prefix-cache eviction on watermark changes) and a compact 2-step confirmed `Media Watermark` row inside the Direct-OAuth MCP/Antigravity Account card (no top alert card bloat, unified `clearPendingConfirmations()` guard).
  - Added direct guidance links to `myactivity.google.com/product/gemini` for Google's newly split **Generative AI Model Training** switches (`Chat content` and `Audio / Live`), which live-probing confirmed are not exposed over mobile OAuth `RobinService` (strictly keeping `gemini-app2api` free of browser-cookie `batchexecute` scraping).

## 1.25.0 — 2026-12-31

### Native Office/UTF-8 Documents & Unified `files` for MCP/CLI (#93), Multi-Frame `TOOL_CALL_LIMIT` Automatic Recovery (#94), and Replayed LiteLLM Tool-Call ID Normalization (#95) (`gemini-app2api@1.25.0`, `pi-gemini-app@0.1.43`, `openclaw-gemini-app@0.1.38`, `opencode-gemini-app@0.1.37`, `mcp-gemini-app@0.2.10`, `gemini-app-cli@0.1.27`, `agy-gemini-app@0.3.8`)

- **Native Office OOXML (`.docx`/`.xlsx`/`.pptx`) & UTF-8 Documents, Document-Scoped `data_analysis_tool`, and Unified `files` Parameter (Partially fixes #93 — thanks `@Ouyang-Yu`)** (`native-wire/robin-current.mjs`, `src/{image-input,anthropic-contract,gemini-api-contract,native-provider}.mjs`, `src/gateway/{native-frame,mcp-tools-schema,mcp-tool-args,mcp-core}.mjs`, `extensions/mcp/{tools-attachments,tools-chat,tools}.js`, `extensions/cli/{cli-args,cli-io,commands-text}.js`):
  - Added native attachment MIME & `FileType` support (`fileType = 11` for PDF & `.xlsx`, `1` for `.docx`/`.pptx`/UTF-8 text/code) with bounded OOXML ZIP header+EOCD verification and full-buffer NUL-free strict UTF-8 validation across Gateway HTTP contracts (OpenAI, Anthropic, Gemini), MCP, and CLI.
  - Added conversation-document-scoped read-only `data_analysis_tool` status-report allowance (computed from full canonical conversation attachments before delta-wire narrowing so Turn 2+ `ContinuationCache` hits on `.xlsx` continue working, keeping `implicitGoogleReports` restricted to `google` and `mutatingOpStarted=1` / `field=7` / plain-text turns strictly fail-closed).
  - Added a unified `files` parameter on `ask_gemini` (backward-compatible with `images`/`documents`, keeping the 16-file cap and HTTP `/mcp` LFI `LOCAL_FILE_PATH_DISABLED` boundary) and CLI `gemini-app ask -f` multimodal parity (keeping `<= 512 KiB` UTF-8 text inline via single-open chunked reads while routing binary/large files through `files`; declining server-side `.zip` extraction and 256/512 MiB default payload bumps to avoid event-loop blocking and V8 OOM).
- **Multi-Frame `TOOL_CALL_LIMIT` Split & Pre-Commit Automatic Recovery (Fixes #94 — thanks `@kyop21`)** (`src/{tool-protocol,native-provider}.mjs`, `src/gateway/{automatic-recovery,http-utils,model-telemetry,native-diagnostic}.mjs`, `extensions/opencode/fetch-http.js`, `docs/COMPLETION_CONTRACT.md`):
  - Split response-side >32 tool-call overflow into `502 TOOL_CALL_LIMIT` (preserving `TOOL_SIZE_LIMIT` for 256 KiB byte bounds and 400 declaration limits), added `TOOL_CALL_LIMIT` to `TOOL_ERRORS`, `PROTOCOL_CODES`, and diagnostics with a targeted 32-call recovery hint, and blocked held-call salvage on `TOOL_CALL_LIMIT` / `PARALLEL_TOOL_CALLS_DISABLED` (including deferred `liveStream.toolError`) so multi-frame runaway turns discard cleanly and auto-recover without leaking partial calls.
- **Deterministic Replayed Tool-Call ID Normalization Across All 4 Protocols (Fixes #95 — thanks `@kyop21`)** (`src/{prompt-tool-schema,openai-contract,openai-response-writers,anthropic-contract,gemini-api-contract}.mjs`, `docs/ARCHITECTURE.md`):
  - Added shared idempotent `normalizeToolCallId` mapping non-standard non-empty IDs up to `64 KiB` (such as LiteLLM `call_<uuid>__thought__<base64>` signatures) to compact 33-character `call_ext_<24hex>` identifiers across OpenAI Chat, Responses (`call_id` + `validateReplayItemId`), Anthropic (`tool_use`/`tool_result` + deferred labels), and Gemini (`functionCall`/`functionResponse` + `explicitCallIds`/`reservedIds`), preserving pairing, duplicate detection, and `ContinuationCache` prefix hits without dumping multi-kilobyte base64 into the prompt.
  - Extracted `src/openai-response-writers.mjs` from `src/openai-contract.mjs` (bringing `openai-contract.mjs` back under 1,000 lines) and updated all packaging/Docker manifests.

## 1.24.0 — 2026-12-31

### Optional Per-API-Key Account Allowlist (#92), Nano Banana 10-Reference Image Conditioning (#87), Tool-Argument Self-Linked URL Unlinking (#89), and OpenCode Opt-In SSE Prefix Buffer & Clearer Error Copy (#91) (`gemini-app2api@1.24.0`, `pi-gemini-app@0.1.42`, `openclaw-gemini-app@0.1.37`, `opencode-gemini-app@0.1.36`, `mcp-gemini-app@0.2.9`, `gemini-app-cli@0.1.26`, `agy-gemini-app@0.3.7`)

- **Optional Per-API-Key Account Allowlist Across Gateway & Admin Panel V2 (Fixes #92 — thanks `@kyop21`)** (`src/gateway/{state,accounts,pool,admin-routes,admission-queue,continuation-cache,request-resumption,chat-execution,app,mcp-http,openai-routes,anthropic-routes,gemini-api-routes}.mjs`, `src/admin-v2/{views,app,state,demo,styles}.{js,css}`, `docs/OPERATIONS.md`):
  - Added optional `allowedAccountIds` (`null` for all accounts, sorted `string[]` allowlist, or `[]` to block with `503 NO_AVAILABLE_ACCOUNTS`) on `POST /admin/api/keys` and new `PATCH /admin/api/keys/:id`, intersected live with deployment `GATEWAY_ROUTING_ACCOUNT_IDS` across OpenAI `/v1/chat/completions`, `/v1/responses`, Anthropic `/v1/messages`, Google Gemini `/v1beta`, all native media routes, `AdmissionQueue`, `RequestResumption`, and `/mcp` (including scoped `gemini_quota`).
  - Added fail-closed downgrade protection (`"scoped:"` SHA-256 key-hash prefix on restricted keys so rolling back to `<= v1.23.0` rejects restricted keys with `401` while keeping unrestricted keys and `state.json` `version: 1` 100% compatible), revoked-key fail-closed lookup (`[]`), selective prefix-cache cursor eviction & sticky-session cleanup on allowlist narrowing without bogus `account_unavailable` failovers, and fail-closed `[]` preservation on account deletion.
  - Added an **Account access** column, badges, **Edit** action, and **All accounts / Selected accounts only** dialog in Admin Panel V2 (with trilingual copy and Demo mode support).
- **Nano Banana Image Conditioning Raised From 4 to 10 Reference Images (Fixes #87 — thanks `@Ouyang-Yu`)** (`src/gateway/native-image-generation.mjs`, `extensions/cli/cli-args.js`, `docs/API_SUPPORT.md`, `README*.md`):
  - Raised `MAX_IMAGE_GEN_REFERENCE_IMAGES` from `4` to `10` across Gateway `POST /v1/images/generations`, MCP `gemini_generate_image`, Direct Bridge, and CLI `gemini-app image --reference-image` (retaining existing per-image and total byte caps).
- **Deterministic Tool-Argument Self-Linked URL Unlinking (Fixes #89 — thanks `@Wiertless`)** (`src/{tool-protocol,native-provider}.mjs`):
  - Added an O(N) bracket scanner that unlinks model-injected markdown self-links (`[https://example.com](https://example.com)`) inside parsed tool-call string arguments (recursively across nested objects/arrays) while preserving any `[url](url)` literally present in caller/tool inputs and leaving assistant prose untouched.
- **OpenCode Opt-In SSE Prefix Buffer & Clearer Error Guidance (Partially fixes #91 — thanks `@Wiertless`)** (`extensions/opencode/{fetch-sse,fetch,fetch-http,auth,plugin,v2}.js`, `extensions/opencode/README.md`):
  - Added opt-in `ssePrefixBufferBytes` / `GEMINI_OPENCODE_SSE_PREFIX_BUFFER_BYTES` (`0..65536`, default `2048`) across OpenCode V1 and V2 so operators can enlarge the pre-commit SSE hold window when long reasoning/preamble precedes tool calls.
  - Replaced terse error bodies in `extensions/opencode/fetch-http.js` with `[CODE]` prefixes and actionable factual guidance while preserving rich timeout phase diagnostics.

## 1.23.0 — 2026-12-30

### Admin Panel V2 Compact Multi-Column Account Cards with Live Request Counts, Hot-Swappable Runtime Settings, Opt-In Quota-Saving Controls (#85), and `native_tool_report_reason` Error Signaling (#86) (`gemini-app2api@1.23.0`, `pi-gemini-app@0.1.41`, `openclaw-gemini-app@0.1.36`, `opencode-gemini-app@0.1.35`, `mcp-gemini-app@0.2.8`, `gemini-app-cli@0.1.25`, `agy-gemini-app@0.3.6`)

- **Admin Panel V2 High-Contrast 4-Row Multi-Column Account Cards & Authoritative Success/Fail Counts** (`src/admin-v2/{account-cards.js,accounts.js,account-privacy.js,state.js,demo.js,styles.css}`, `src/gateway/{pool.mjs,app.mjs}`, `docs/ARCHITECTURE.md`):
  - Replaced single-column account strips with a responsive multi-column grid (3 columns on `1440px` desktop, 2 on tablet, 1 on mobile) featuring elevated card contrast, a recessed 2-column `Now` / `Week` quota box with 6px progress bars and compact reset countdowns, inline model verification chips + live `OK %` / readiness pills, exception-only alerts (`Sign in again`, `ToS err`, `Cooldown`, `History OFF`, `Memory ON`, `Excluded`, `Quota err`), and Drawer-only secondary details (`Test`, Terms, observation timestamps, healthy privacy controls).
  - Added authoritative per-account `stat.successes` tracking in `AccountPool` across `run`, `runTest`, and `benignPostIdle`, displayed on every card alongside failures, active concurrency (`⚡ n/2`), and cumulative output volume (`formatBytes`).
- **Hot-Swappable Admin Panel V2 Runtime Settings & Read-Only Startup Runtime Facts** (`src/gateway/{settings-schema.mjs,state.mjs,admin-routes.mjs,app.mjs}`, `src/admin-v2/{views.js,state.js,demo.js,styles.css}`, `scripts/internal-server.mjs`, `docs/ARCHITECTURE.md`):
  - Extracted `src/gateway/settings-schema.mjs` and moved 6 high-frequency runtime knobs into Admin Settings with immediate live-hot-swap (`defaultReasoningEffort`, `maxRecoveryRetries`, `chatStreamThoughts`, `quotaFailoverEnabled`, `emptyResponseFailoverEnabled`, `automaticRecoveryEnabled`) following `Admin saved > startup env > default` precedence, guarded by `409 LIVE_VALIDATION_LOCKED` during live-validation locks.
  - Added a read-only, strictly sanitized `runtimeFacts` table surfacing startup-only env parameters (network, transport timeouts, prefix cache TTL/caps, continuation limits) without exposing secrets or raw User-Agent strings.
- **Opt-In Quota-Saving Controls & Direct Bridge Prefix-Cache Diagnostics (Fixes #85 — thanks `@WhiCCX0`)** (`src/gateway/{environment.mjs,chat-execution.mjs,pool.mjs,automatic-recovery.mjs,app.mjs}`, `extensions/mcp/direct-bridge.js`, `.env.example`, `docs/{API_SUPPORT,OPERATIONS}.md`):
  - Added `GEMINI_DEFAULT_REASONING_EFFORT` (`defaultReasoningEffort`) to lower default thinking effort on requests that omit explicit reasoning effort, `GEMINI_MAX_RECOVERY_RETRIES` (`maxRecoveryRetries`) to cap non-transport automatic recovery retries, and `X-Gemini-Prefix-Cache` / `X-Gemini-Prefix-Cache-Reason` diagnostic headers on Direct Bridge responses.
- **Sanitized `error.native_tool_report_reason` on OpenCode JSON & SSE Errors (Fixes #86 — thanks `@WhiCCX0`)** (`extensions/opencode/{fetch-http,fetch-sse,fetch}.js`, `src/gateway/native-tool-guidance.mjs`):
  - Exposed allowlisted `error.native_tool_report_reason` (`unexpected_tool`, `unverified_report`, `report_limit`, `invalid_report`) on `UNSUPPORTED_NATIVE_TOOL_REPORT` JSON responses and post-commit SSE error frames so downstream agents can programmatically distinguish unsupported built-in tool invocations from unverified/invalid status reports.

## 1.22.0 — 2026-12-29

### Omni 1.2 Multi-Reference Video Generation (#84), Explicit Search Grounding Verification (`grounding_verified`) (#83), `ListConversationsRequest` Native ToS Metadata Fix, Static GitHub Pages Live Demo, Automated MCP Registry OIDC Publishing, and Full Roll-Up of Extension Fixes (#71–#74, #81, #82) (`gemini-app2api@1.22.0`, `pi-gemini-app@0.1.40`, `openclaw-gemini-app@0.1.35`, `opencode-gemini-app@0.1.34`, `mcp-gemini-app@0.2.7`, `gemini-app-cli@0.1.24`, `agy-gemini-app@0.3.5`)

- **Omni 1.2 Video Conditioning — Up to 5 Reference Images + 1 Reference Video (Fixes #84 — thanks `@narcissism`)** (`src/gateway/{native-video-generation,media-routes,media-execution,mcp-http}.mjs`, `extensions/mcp/{tools,tools-media,tools-definitions,gateway-client,direct-bridge}.js`, `extensions/cli/{cli,cli-args}.js`, `extensions/antigravity/skills/agy-gemini-app/SKILL.md`, `docs/API_SUPPORT.md`):
  - Expanded native Veo / Omni 1.2 conditioning to up to **5 reference images** plus **1 optional reference video** (`mp4`/`webm`/`mov`/`mpeg`, up to `20 MiB`, combined `maxTotalAttachments` cap) across Gateway `POST /v1/videos/generations`, MCP `gemini_generate_video`, Gateway `/mcp`, and CLI `gemini-app video --reference-video`, with `omni` / `omni-1.2` model aliases and HTTP `/mcp` `LOCAL_VIDEO_PATH_DISABLED` LFI guards.
- **Explicit Search Grounding Verification (`grounding_verified`) Across All Protocols (Fixes #83 — thanks `@jiejie-0806`)** (`src/gateway/{response-delivery,gemini-api-delivery,mcp-http,http-utils}.mjs`, `src/openai-contract.mjs`, `extensions/mcp/{tools-search,tools-definitions}.js`, `docs/API_SUPPORT.md`):
  - Surfaced `native_search.grounding_verified` (`true` when verified upstream search queries or citations are present, `false` when the model answered without verified Google Search grounding) and `X-Gemini-Grounding-Verified: true|false` across OpenAI Chat Completions, OpenAI Responses (JSON & SSE), Google Gemini `/v1beta` `googleSearch`, and MCP `_meta.grounding_verified`.
- **Native Conversation Listing & Clear-All Fix for Native-Only ToS Accounts** (`src/gateway/native-conversation-cleanup.mjs`, `test/conversation-cleanup-core.test.mjs`):
  - Included `ROBINRequestMetadata` (`field 4`, `clientType: 21`, `NATIVE_VERSION`) in `ListConversationsRequest` matching all other metadata-taking `RobinService` RPCs, fixing `gRPC 9` (`CLEANUP_REJECTED`) on Admin Clear All, CLI `conversations count|clear-all`, and MCP/Pi/OpenClaw/OpenCode clear-all for accounts whose ToS was accepted via native `AcceptTermsOfService` without opening `gemini.google.com` in a browser.
- **Static GitHub Pages Live Demo & Automated Official MCP Registry OIDC Publishing** (`.github/workflows/{pages,mcp-registry}.yml`, `scripts/{publish-all,publish-mcp-registry}.mjs`, `src/admin-v2/demo.js`, `README*.md`):
  - Published a read-only interactive Admin Panel V2 live demo on GitHub Pages (`https://shawt.im/gemini-app2api/`), refreshed trilingual READMEs highlighting the all-in-one multimodal hub, and automated Official MCP Registry publication via GitHub Actions OIDC (`v*.*.*` / `extensions/mcp/server.json`) with `wait-for-npm`.
- **Bundled Extension & Protocol Fixes Since `v1.21.0` (#71–#74, #81, #82)**:
  - Rolls up the intermediate extension patches into the full `v1.22.0` Gateway + 5-package release: accurate `UNSUPPORTED_NATIVE_TOOL_REPORT` reason classification (`#82`), OpenCode SSE tool-batch atomicity (`#81`), UTF-8 byte usage parity across ASCII/CJK (`#72`), stateless hard-quota & bounded-recovery HTTP signaling (`#73`, `#74`), and opt-in OpenCode `limit.output` override + advisory token-limit headers (`#71`).

## Extension Patches — 2026-12-27

### Native Status Report Reason Classification & Accurate Guidance (#82) (`opencode-gemini-app@0.1.33`)

- **Accurate `UNSUPPORTED_NATIVE_TOOL_REPORT` Guidance Without False Built-In Tool Claims (Fixes #82 — thanks `@WhiCCX0`)** (`native-wire/robin-current.mjs`, `src/gateway/{native-frame,native-tool-guidance,http-utils,response-delivery,mcp-http,native-search-diagnostic,native-media-turn}.mjs`, `src/admin-v2/state.js`, `extensions/mcp/{gateway-client,direct-bridge,tools-definitions}.js`, `extensions/opencode/fetch-http.js`, `extensions/pi/stream-support.js`):
  - Separated established native tool invocations / mutations (`unexpected_tool`) from unverified status reports (`unverified_report`), exceeded report budgets (`report_limit`), and invalid wire reports (`invalid_report`) while preserving fail-closed validation, `UNSUPPORTED_NATIVE_TOOL_REPORT`, HTTP `422`/`502`, `x-should-retry: false`, and zero leaked tool calls across all surfaces.
  - Replaced misleading built-in native-tool / media-endpoint copy on unverified, invalid, and over-limit reports with neutral guidance across OpenCode (JSON + SSE), Gateway (OpenAI / Anthropic / Gemini / `/mcp` / Admin Playground), Direct Bridge, MCP, CLI, Pi, and OpenClaw.

## Extension Patches — 2026-12-25

### OpenCode SSE Tool-Batch Atomicity (#81), UTF-8 CJK Usage Parity (#72), and Hard-Quota / Recovery HTTP Signaling (#74, #73) (`opencode-gemini-app@0.1.32`, `pi-gemini-app@0.1.39`)

- **OpenCode SSE Tool-Batch Atomicity (Fixes #81 — thanks `@WhiCCX0`)** (`extensions/opencode/{fetch-sse,fetch}.js`):
  - Disabled `salvageToolErrors` unconditionally in OpenCode SSE delivery so failed tool-validation batches (`UNDECLARED_TOOL`, `INVALID_TOOL_JSON`, etc.) never leak unpublished staged tool calls after retries are exhausted — both pre-commit (`502` matching JSON) and post-commit (mid-stream SSE error frame) — while preserving timeout salvage and `rejectParallelCallSalvage: true`.
- **UTF-8 Byte Usage Parity Across Core, OpenCode & Pi (Fixes #72 — thanks `@WhiCCX0`)** (`src/{openai-usage,openai-contract}.mjs`, `src/gateway/continuation-cache.mjs`, `extensions/opencode/fetch-http.js`, `extensions/pi/{stream-support,stream}.js`):
  - Unified prompt, cached-prefix, image-URL, and completion estimators on UTF-8 bytes (`Buffer.byteLength(..., 'utf8')`) so identical ASCII or CJK prompts and replies produce equal token counts and CJK prefix-cache hits never clamp uncached input tokens to `0`; aligned OpenCode JSON per-call tool sizing with SSE.
- **OpenCode Stateless Hard-Quota & Bounded-Recovery HTTP Signaling (Fixes #74, #73 — thanks `@WhiCCX0`)** (`extensions/opencode/{fetch-http,fetch,fetch-sse,account-state,auth,v2}.js`):
  - `NATIVE_QUOTA_EXHAUSTED` (429) now emits `x-should-retry: false`, `error.quota_reason` (reusing `src/gateway/quota-failover.mjs`), and trustworthy `retry-after` strictly from mode-matched / confirmed-exhausted passive `quotaObservation` or pinned runtime cached `>= 100%` GXU windows (zero extra RPCs; `NATIVE_QUOTA_INSUFFICIENT` and `NATIVE_RATE_LIMITED` stay retryable without synthetic fallbacks).
  - Emits `x-should-retry: false` on exhausted bounded non-transport recovery (`tool_protocol`, `structured_output`, `empty_response`, `provider_soft_error`, `incomplete_response`) and Gateway's `x-gemini-provider-attempts` header across JSON, SSE, and `REQUEST_DEADLINE` responses.

## 1.21.0 — 2026-12-25

### 4-Protocol Universal Gateway (Anthropic `/v1/messages` + Google Gemini `/v1beta/models/*` + OpenAI `/v1` + MCP `/mcp`), Zero-Clone `npx gemini-app2api`, Official MCP Registry Listing, Quota-Aware Pool Routing, OpenCode SSE Pre-Commit Tool/Prefix Holding (#67, #68), HTTP/2 Handshake Deadline & Opt-In Request Gzip (#69), and Magpie `auth.usage()` Coalescing (#70) (`gemini-app2api@1.21.0`, `pi-gemini-app@0.1.38`, `openclaw-gemini-app@0.1.34`, `opencode-gemini-app@0.1.31`, `mcp-gemini-app@0.2.6`, `gemini-app-cli@0.1.23`, `agy-gemini-app@0.3.4`)

- **Google Gemini Native REST API (`/v1beta/models/*`) & End-to-End Tool Conversion** (`src/gemini-api-contract.mjs`, `src/gateway/{gemini-api-delivery,gemini-api-routes,security,http-utils,chat-execution,diagnostics-bundle,app}.mjs`, `docs/{API_SUPPORT,ARCHITECTURE}.md`):
  - Added zero-dependency Gateway support for `GET /v1beta/models` (+ `/{model}`), `POST /v1beta/models/{model}:generateContent`, `POST /v1beta/models/{model}:streamGenerateContent` (`?alt=sse` SSE and chunked JSON-array streaming with `2,048`-byte pre-commit prefix hold), and zero-RPC `POST /v1beta/models/{model}:countTokens`, enabling zero-plugin `gemini` CLI (`GOOGLE_GEMINI_BASE_URL`), `@google/genai` / `google-genai` SDKs, and native Gemini aggregator channels.
  - Supports `x-goog-api-key`, `Authorization: Bearer`, and `?key=` authentication (with query-secret redaction across request logs, diagnostics, and dot-segment target guards), route-scoped `gemini-*pro*` → `gemini-neon` / `gemini-*flash*` → `gemini-helium` / `gemini-*flash-lite*` → `gemini-auto` aliases (alias-isolated in `RequestResumption`), recursive Google `Schema` conversion (uppercase types, combinator-safe `nullable: true`, protobuf int64 string bounds, and compiled `response` schemas), `ANY`/`AUTO`/`NONE`/`allowedFunctionNames`, single & parallel with-ID / ID-less `functionCall` ↔ `functionResponse` pairing, `thought: true` & `thoughtSignature` replay, multimodal `inlineData` (images, PDF, audio, video), `thinkingConfig`, `responseMimeType` + `responseSchema`, and `tools: [{ googleSearch: {} }]` → `native_search`.
- **Anthropic Messages API (`POST /v1/messages` & `POST /v1/messages/count_tokens`)** (`src/anthropic-contract.mjs`, `src/gateway/{anthropic-delivery,anthropic-routes,request-identity,security,http-utils,chat-execution,app}.mjs`, `docs/{API_SUPPORT,ARCHITECTURE}.md`):
  - Added zero-dependency Gateway support for Claude Code (`ANTHROPIC_BASE_URL` without `/v1`), CC Switch, and Anthropic SDKs with `x-api-key` / `Bearer` auth, `?beta=true|false`, route-scoped `claude-*haiku*` → `gemini-helium` and `claude-*opus*`/`claude-*sonnet*`/`claude-3*`/`claude-4*` → `gemini-neon` aliases, validated custom `tools` (`tool_use` / ordered multi-`tool_result` expansion), `thinking` (`enabled` / `adaptive` / `disabled` streaming `thinking_delta` + `signature_delta`), base64/opt-in URL images & native resumable HTTP/2 PDF `document` uploads, hashed `metadata.user_id` sticky `1014` prefix-cache continuation, `2,048`-byte pre-commit prefix hold, and fail-closed `400` on unsupported Anthropic server tools.
- **4-Protocol Admin Console V2 Showcase & Request Filtering** (`src/admin-v2/{views,state,requests,demo}.js`):
  - Surfaced all 4 native protocol endpoints (`OpenAI /v1`, `Anthropic /v1/messages`, `Google Gemini /v1beta`, `MCP /mcp`) across the API Keys endpoint directory strip, Client Setup protocol badges, Overview quick-connect presets, and trilingual `Claude Code` & `Gemini CLI` / `@google/genai` setup snippets (automatically omitting `/v1` on `Claude Code` and `Gemini CLI` tabs), plus `/v1/messages` and `/v1beta/models` Request Explorer filters.
- **Quota-Aware Within-Tier Account Pool Selection** (`src/gateway/pool.mjs`):
  - Upgraded `AccountPool.#selectAccount` to prefer accounts with higher fresh (`<= 30m`, pre-`window_refresh`) verified (`used`/`remaining`) remaining quota within the same tier using a `5%` top-band round-robin tie-breaker, while keeping unknown/unprobed/`unspecified` accounts unpenalized at parity with `maxKnown` and preserving sticky session affinity and lowest-sufficient-tier conservation.
- **OpenCode / Magpie Pre-Commit SSE Prefix & Tool-Batch Holding (Fixes #67, #68 — thanks `@WhiCCX0`, `@brigealong`)** (`extensions/opencode/{fetch,fetch-sse}.js`, `src/gateway/{soft-error,native-stream-buffer}.mjs`, `src/native-provider.mjs`):
  - Added `DEFAULT_SSE_PREFIX_BUFFER_BYTES = 2048` (`ssePrefixBufferBytes`) and pending tool-batch staging in OpenCode / Magpie SSE delivery alongside `couldBeSoftErrorPrefix` / `holdSoftErrorPrefix`, ensuring truncated tool blocks after short preambles, malformed parallel tool batches, `tool_choice` violations, forbidden interrupted parallel batches (`parallel_tool_calls: false`), and pre-commit HTTP 4xx/5xx upstream errors match JSON retry and HTTP status semantics while halting immediately on caller `AbortSignal`.
- **HTTP/2 Separate Connection/Handshake Deadline & Opt-In Outbound gRPC Gzip (Fixes #69 — thanks `@brigealong`)** (`src/gateway/native-transport.mjs`, `extensions/opencode/fetch.js`):
  - Added configurable `connectTimeoutMs` (`DEFAULT_HTTP2_CONNECT_TIMEOUT_MS = 10_000`, `GEMINI_CONNECT_TIMEOUT_MS` / `OPENCODE_GEMINI_CONNECT_TIMEOUT_MS`, `0` disables, capped by `timeoutMs`, cleared on `remoteSettings` / response headers) so stalled proxy/TLS/H2 handshakes fail fast (`504 NATIVE_TRANSPORT_TIMEOUT`, preserving non-retry timeout policy) without cutting into slow generation budgets, plus opt-in `requestGzip` (`default: false`, `GEMINI_REQUEST_GZIP=1` / `OPENCODE_GEMINI_REQUEST_GZIP=1`) compressing `>= 1 KiB` outbound `ProcessQuery` gRPC frames asynchronously at gzip level 1 and forwarding injected `{ env }` through OpenCode to `connectHttp2`.
- **Magpie `auth.usage()` Single-Flight Coalescing, 30s Snapshot Cache & Warm Tier Reuse (Fixes #70 — thanks `@brigealong`)** (`extensions/opencode/{account-state,auth}.js`):
  - Reused warm per-account subscription tier cache + `probeTierSingleFlight` inside `auth.usage()` and added refcounted per-account `GetUsageInfo` single-flight coalescing with a bounded 30-second RAM snapshot cache (`options.asked === true` manual refresh bypass with monotonic generation guard against stale background overwrites, independent per-waiter `AbortSignal` cancellation, rotated-tier freshness preservation, and immediate invalidation on logout, switch, or rotation).
- **Zero-Clone `npx -y gemini-app2api` & Official MCP Registry Listing** (`scripts/{build,check}-gateway-package.mjs`, `bin/gemini-gateway`, `src/gateway/environment.mjs`, `extensions/mcp/server.json`, `scripts/check-mcp-package.mjs`, `README*.md`):
  - Added staged zero-dependency `gemini-app2api` npm packaging (`npx -y gemini-app2api`, CWD `.env` trust-boundary hardening, `publish:all` + standalone `publish:mcp:registry`), published `io.github.ShawTim/mcp-gemini-app` to the Official MCP Registry with manifest invariant checks, and refreshed trilingual READMEs & Admin V2 hero screenshots.

## 1.20.1 — 2026-12-24

### Direct Bridge Quota Cooldown & Reset-Time Errors (#65), Configurable Prefix Cache Idle/Max-Age TTL (#66), Local-Timezone Quota Countdowns & Top Usage Card (#64), Google Workspace Quota Guidance (#63), Redacted Bug-Report Bundle, and Admin Request Explorer Upgrades (`pi-gemini-app@0.1.37`, `openclaw-gemini-app@0.1.33`, `opencode-gemini-app@0.1.29`, `mcp-gemini-app@0.2.3`, `gemini-app-cli@0.1.22`, `agy-gemini-app@0.3.3`)

- **Direct Bridge Per-Mode Quota Cooldown, `Retry-After` & Reset-Time Errors (Fixes #65 — thanks `@laubonghaudoi`)** (`extensions/mcp/{direct-bridge,direct-bridge-quota}.js`, `src/gateway/{quota,response-delivery}.mjs`, `src/native-provider.mjs`, `scripts/build-mcp-package.mjs`, `docs/ARCHITECTURE.md`):
  - Added a dedicated RAM-only per-`(accountEpoch, modeCategory)` quota controller (`extensions/mcp/direct-bridge-quota.js`) with two-phase provisional cooldowns and decoupled single-flight `GetUsageInfo` probing, stopping upstream retry storms on `NATIVE_QUOTA_EXHAUSTED` (including zero-output SSE `comments_only` keepalive turns) while leaving other modes (`gemini-helium`, `gemini-auto`) and account switches immediately unaffected.
  - Emits `Retry-After` and `X-Should-Retry: false` on hard exhaustion (and `retryable: false` terminal SSE errors on Direct Bridge keepalive paths), surfaces friendly reset-time messages with model-switch suggestions using same-frame passive quota metadata first (zero extra RPC when available) and bounded negative caching on `QUOTA_AUTH_REJECTED`, and keeps transient `NATIVE_QUOTA_INSUFFICIENT` (downgrade reason `8`) unblocked with `Retry-After: 5`.
- **Configurable Prefix Cache Idle TTL & Max Age + Retirement Counters (Fixes #66 — thanks `@WhiCCX0`)** (`src/gateway/continuation-cache.mjs`, `src/gateway-server.mjs`, `extensions/opencode/{fetch-cleanup.js,README.md}`, `extensions/pi/stream.js`, `extensions/openclaw/stream.js`, `extensions/mcp/direct-bridge.js`, `.env.example`, `compose.yaml`, `docs/OPERATIONS.md`):
  - Added a single shared env resolver `resolvePrefixCacheTtlEnv()` supporting `GEMINI_PREFIX_CACHE_IDLE_TTL_MINUTES` (`1–1440`, default `60`) and `GEMINI_PREFIX_CACHE_MAX_AGE_MINUTES` (`1–1440`, default `180`, enforcing `idle <= maxAge`) across OpenCode V1/V2 (Magpie), Pi, OpenClaw, Direct Bridge, and Gateway.
  - Exposed aggregate `retirements: { idle, maxAge, maxTurns }` counters in `ContinuationCache.snapshot()` attributing lazy purges to the earlier-elapsed expiry deadline, and clarified docs distinguishing cursor TTL from `GEMINI_AUTO_DELETE_CONVERSATIONS=0`.
- **Local-Timezone Quota Reset Countdowns & Top Usage Card (Fixes #64 — thanks `@laubonghaudoi`)** (`extensions/mcp/account-app-{i18n,main,runtime,views-cards}.js`, `src/gateway/quota.mjs`, `extensions/pi/provider.js`, `src/admin-v2/{state,accounts}.js`):
  - Formatted quota reset timestamps in local timezone with live 60-second countdown ticks, distinct past-reset vs `<60s` resetting-soon states, and UTC tooltips across Antigravity MCP App, Pi/OpenClaw/CLI `formatQuotaDisplay()`, and Admin Panel V2 (strictly gated on verified `window_refresh` provenance).
  - Moved the **Usage & Models** (and connected Gateway Pool) card to the top of the Antigravity MCP App panel.
- **Google Workspace / Managed Account Quota Guidance & 403/gRPC-7 Refresh Guard (Fixes #63 — thanks `@gessdon`)** (`src/gateway/{quota,http-utils}.mjs`, `src/admin-v2/{accounts,state}.js`, `extensions/mcp/{tools-account,tools-definitions}.js`, `extensions/pi/provider.js`, `extensions/openclaw/{index,usage}.js`):
  - Unified conditional `QUOTA_AUTH_REJECTED` guidance across Gateway Admin, MCP, CLI, Pi, and OpenClaw (`formatQuotaAuthRejectedGuidance` in `src/gateway/quota.mjs`), preserved deterministic `sortQuotaUsageRows` order in OpenClaw `/usage`, fixed Admin bulk refresh error shapes, and stopped futile OAuth refreshes on explicit HTTP `403` / gRPC `7` quota denials.
- **One-Click Redacted Bug-Report Bundle & Admin Request Explorer Upgrades** (`src/gateway/{diagnostics-bundle,admin-routes,app}.mjs`, `src/admin-v2/{requests,views,state,app,demo,styles.css}`, `.github/ISSUE_TEMPLATE/bug_report.yml`, `Dockerfile`, `.dockerignore`, `docs/ARCHITECTURE.md`):
  - Enriched `GET /admin/api/diagnostics` via positive typed projections (`runtime`, anonymized `accountSummary`, `recentErrors` reusing canonical `safeNativeEvidence`, `recentFailovers`, and boolean `outboundUserAgentConfigured` / `hostClass` without exposing raw User-Agent strings, bind IPs, or PII) and added one-click **Copy redacted bug report** (with cold-load Promise `ClipboardItem` support and focus recovery) in Admin Settings and Request Inspector alongside an updated GitHub bug report template.
  - Extracted `src/admin-v2/requests.js` and upgraded Request Explorer with Endpoint, Prefix Cache, granular Status (`429` / `4xx` / `5xx`, plus unified `outputIncomplete` classification), account-label search, true request-time `at` sorting (`newest` / `slowest` / `fastest`), and a live filtered summary strip (matched, errors, prefix hits, P50/P95).
- **CI & Prerelease Hygiene** (`scripts/offline-product-tests.mjs`, `src/admin-v2/styles.css`):
  - Registered `native-tool-guidance.test.mjs` and `mcp-direct-bridge-quota.test.mjs` in the offline product suite, prevented 320px Admin topbar wrapping on Linux fonts, and ensured prerelease runs the full CI gate set.

## 1.20.0 — 2026-12-22

### Magpie First-Class Integration, Medium Thinking Level 4, Unified Native-Tool Rejection Guidance (#62), 15s Prefix Cache Grace & Inline Image Delta Turns (#61), Admin V2 UX/Grouping & Configurable Outbound User-Agent, Per-Account `clientInstanceId`, and Modular Architecture Refactor (`pi-gemini-app@0.1.36`, `openclaw-gemini-app@0.1.32`, `opencode-gemini-app@0.1.28`, `mcp-gemini-app@0.2.2`, `gemini-app-cli@0.1.21`, `agy-gemini-app@0.3.2`)

- **Magpie & OpenCode Dual-Compat Integration** (`magpie-plugin.json`, `extensions/opencode/{package.json,server.js,index.js,plugin.js,account-state.js,fetch.js}`, `scripts/{build,check}-opencode-package.mjs`):
  - Added dual-compatible `./server` entrypoint (`{ id, server, setup }`), clean single-export root (`index.js`), root `magpie-plugin.json` monorepo discovery, and unified `extensions/opencode/package.json` (`"type": "module"`).
  - Supported Magpie `x-magpie-effort` (`off`/`max` aliases) and enforced immutable per-account `AccountRuntime` ownership with verified token-rotation lineage, revoked-runtime guards, and unified 10-minute single-flight tier TTL across multi-account switches.
- **Unified Native-Tool Rejection Guidance, Non-Retryable Headers & Sticky Affinity Preservation (Fixes #62 — thanks `@WhiCCX0`)** (`src/gateway/{native-tool-guidance,http-utils,openai-routes,response-delivery,pool,mcp-http,native-frame,native-image-generation,native-media-turn,native-search-diagnostic}.mjs`, `src/admin-v2/state.js`, `extensions/mcp/{direct-bridge,tools,tools-definitions}.js`, `extensions/cli/{cli,cli-args}.js`, `extensions/opencode/fetch-http.js`, `extensions/pi/stream-support.js`):
  - Added a single shared guidance module (`src/gateway/native-tool-guidance.mjs`) providing actionable, surface-specific next steps (text/SVG/ASCII rephrasing vs exact `/v1/images|music|videos/generations`, `gemini_generate_*` MCP tools, or `gemini-app image|music|video` CLI commands) while scoping dedicated Search/YouTube/media tool rejections separately.
  - Marked `UNSUPPORTED_NATIVE_TOOL_REPORT` / `UNSUPPORTED_NATIVE_TOOL_EVENT` non-retryable across all surfaces: `422` + `X-Should-Retry: false` on OpenCode/Magpie and Antigravity Direct Bridge, `502` + `X-Should-Retry: false` + terminal JSON/SSE metadata on Gateway, `_meta.retryable: false` on MCP (direct, Gateway-backed, and `/mcp`), and `retryable: false` on CLI `--json`.
  - Stopped poisoning Gateway `session.lastFailure` on prompt-triggered text-chat native-tool rejections so follow-up turns remain sticky on the same account.
- **Prefix Cache 15s Post-Complete Grace & Inline Image Delta Turns (Fixes #61 — thanks `@laubonghaudoi`)** (`src/gateway/{continuation-turn,continuation-prompt}.mjs`, `src/native-provider.mjs`):
  - Widened default continuation post-complete grace to `15s` (including text-only turns) and enabled 1014 prefix cache hits on delta follow-up turns carrying new inline images.
- **Medium Thinking Effort (Robin Level 4) & Live Thinking Probe** (`src/openai-contract.mjs`, `src/gateway/*`, `extensions/*`, `scripts/probe-thinking-levels.mjs`):
  - Mapped `medium` reasoning effort to Robin `thinkingLevel: 4` across Gateway, OpenCode/Magpie, Pi, OpenClaw, MCP, and CLI, and added `npm run probe:thinking-levels` for live upstream verification.
- **Per-Account Runtime `clientInstanceId` (Field 23) Stabilization** (`src/gateway/{native-transport,accounts,media-execution,native-video-*}.mjs`, `src/native-provider.mjs`, `extensions/*`):
  - Stabilized Field 23 `clientInstanceId` per account runtime session (ephemeral UUID, never persisted) and unified Veo start + poll turns under one shared UUID.
- **Admin Panel V2 & Antigravity MCP App UX Upgrade + Configurable Outbound User-Agent** (`src/admin-v2/*`, `src/gateway/{outbound-proxy,state,app,admin-routes}.mjs`, `extensions/mcp/account-app*.js`):
  - Added subscription tier grouping, AND filtering, sorting, media endpoint display in request metadata, and Modern Web Guidance UX/accessibility polish across Admin Panel V2 and Antigravity MCP App.
  - Added configurable `Outbound User-Agent` setting in Admin Panel (validated printable ASCII, live runtime precedence: Admin setting > `GEMINI_USER_AGENT` > `'node'`).
- **Modular Source Architecture Refactor (Waves 1–4)** (`src/gateway/*`, `src/admin-v2/*`, `src/native-provider.mjs`, `extensions/*`, `docs/ARCHITECTURE.md`):
  - Split remaining >1,000-line runtime monoliths (`mcp-core`, `mcp/tools`, `account-app`, `cli`, `gateway/app`, `native-video-generation`, `opencode/fetch+v2`, `mcp/auth`, `pi/stream`, `native-provider`, `admin-v2/app`) into cohesive acyclic modules and synchronized `docs/ARCHITECTURE.md`.

## 1.19.1 — 2026-12-21

### Veo Async Polling & Multi-Account Paid Pool Failover, Implicit Read-Only Google Grounding (#60), OAuth Diagnostics & Granted Scopes (#59), Deterministic Quota Row Order, and Multimodal 1014 Continuation Grace (`pi-gemini-app@0.1.35`, `openclaw-gemini-app@0.1.31`, `opencode-gemini-app@0.1.27`, `mcp-gemini-app@0.2.1`, `gemini-app-cli@0.1.20`, `agy-gemini-app@0.3.1`)

- **Veo Async Polling Fix, Structured Daily-Limit Classification & Multi-Account Paid Failover** (`native-wire/robin-video.mjs`, `src/gateway/{native-video-generation,app,mcp-core}.mjs`, `extensions/mcp/{tools,cli,account-app-i18n,settings}.js`, `src/admin-v2/app.js`, `README*.md`, `docs/API_SUPPORT.md`):
  - Reverted Veo video/GIF generation (`ProcessQuery` + `GetConversationTurn`) from `temporaryChat: true` back to `temporaryChat: false` with automatic best-effort `DeleteConversation` cleanup in `finally` so Google's async Veo worker reliably writes completed results instead of stalling in infinite `video_pending` polling; synced Veo privacy copy across docs, Admin UI, and extensions.
  - Decoded Google's structured `ToolReport` Veo daily-limit failure (`video_generation`, status `4`, `f4.f2.f9.f1=1`) as `429 NATIVE_QUOTA_EXHAUSTED` instead of `502 VIDEO_GENERATION_NO_VIDEO`.
  - Distinguished transient `video_pending` placeholders from terminal/malformed video evidence (`hasTerminalVideoEvidence`) and added monotonic Phase-1 → Poll-1 failover guards plus container wire-type validation, so exhausted paid accounts (e.g. AI Plus) seamlessly fail over to healthy paid accounts (e.g. AI Pro) while preserving `generationCommitted: true` (`X-Should-Retry: false`) on any completed video, malformed frame, non-quota error, or Poll-2+ failure.
- **Accept Implicit Read-Only Google Grounding Reports (Fixes #60 — thanks `@goldtetsola`)** (`src/native-provider.mjs`, `native-wire/robin-current.mjs`, `src/gateway/native-evidence.mjs`, `src/gateway/native-diagnostic.mjs`, `src/gateway/native-search-diagnostic.mjs`):
  - Ordinary turns continue requesting `disableNativeTools` (`field 15=1`) and `isPersonalContextDisabled` (`field 39=1`), while now tolerating typed read-only `google` grounding reports with zero `mutatingOpStarted` and zero `field 7` tool operations — continuing to fail closed on all personal/Workspace tools and mutations.
- **OAuth Token-Exchange Diagnostics & Granted-Scope Preservation (Partial #59 — thanks `@wray-lee`)** (`src/gateway/{oauth-login-policy,accounts,cli-login}.mjs`, `native-wire/oauth-loopback.mjs`, `src/admin-v2/app.js`, `docs/ARCHITECTURE.md`):
  - Preserved canonical OAuth token-exchange error codes (`OAUTH_ACCESS_DENIED`, `OAUTH_INVALID_SCOPE`, etc.) and bounded upstream HTTP status codes through the Gateway and Admin UI instead of collapsing into generic `OAUTH_LOGIN_FAILED`.
  - Persisted and reused narrower `grantedScopes` returned at login during token refresh so refresh no longer fails with `invalid_scope`.
- **Deterministic Quota Row Ordering, Multimodal 1014 Continuation Grace & Admin Mobile Polish** (`src/gateway/quota.mjs`, `src/admin-v2/app.js`, `src/admin-v2/styles.css`, `src/gateway/continuation-turn.mjs`, `scripts/probe-upstream-isolation.mjs`):
  - Normalized `GetUsageInfo` quota rows deterministically (`Current usage` → `Weekly limit`) at the single source of truth (`decodeUsageInfo` and `safeQuota`) with defensive sorting in `admin-v2`, eliminating random window flipping in Admin account drawers.
  - Widened default post-complete grace to `6s` for multimodal 1014 continuation turns and fixed `wireEnded` evidence tracking.
  - Wrapped long action buttons cleanly on 390px mobile viewports and added manual live upstream isolation probe (`npm run probe:upstream-isolation`).

## 1.19.0 — 2026-12-20

### One-Click Antigravity Global Model Routing (Gateway & In-Process Direct OAuth Bridge), Smart Restart Detection, Request-Triggered Auto-Delete & Clear ALL Conversations, `gemini-auto` 1014 Media Prefix Cache, and OAuth Proxy/Timeout Hardening (Fixes #52, #53) (`pi-gemini-app@0.1.34`, `openclaw-gemini-app@0.1.30`, `opencode-gemini-app@0.1.26`, `mcp-gemini-app@0.2.0`, `gemini-app-cli@0.1.19`, `agy-gemini-app@0.3.0`)

> **Model Catalog Simplification**: Retired `gemini-helium-low` and `gemini-flash-lite` from published model lists across Gateway, Admin, CLI, MCP, Pi, OpenClaw, and OpenCode — both remain accepted as transparent compatibility aliases resolving to `gemini-auto` (`temporaryChat: true`, zero Gemini History residue, 1014 Prefix Cache enabled).

- **One-Click Official Antigravity Model Routing & In-Process Direct OAuth Bridge (#53 — thanks `@manymore13`)** (`extensions/mcp/{antigravity-routing,direct-bridge-config,direct-bridge,direct-bridge-supervisor,tools-antigravity,tools,account-app,account-app-i18n,cli}.js`, `extensions/antigravity/plugin.json`, `docs/ARCHITECTURE.md`):
  - Added official `~/.gemini/config/config.json` OpenAI-compatible routing with atomic write + read-back verification, ownership/drift tracking, inline confirmation, safe 1-click **Disable & Restore** (primary button), and offline CLI recovery (`npx -y mcp-gemini-app antigravity-routing status|enable|disable [--force]`).
  - Added a lightweight loopback Direct OAuth OpenAI bridge (`mcp-gemini-app proxy`, auto-started in-process by the MCP server with leader/follower handoff, 2-step HMAC `/health?nonce` probe, and `authStoreId` credential isolation) so Direct OAuth users can route all Antigravity conversations without deploying a standalone Gateway.
  - Added **smart restart detection** comparing live `config.json` against the MCP server boot snapshot so `RESTART REQUIRED` callouts only appear when a restart is genuinely needed and automatically clear once Antigravity restarts.
  - Replaced the Connection Mode tab bar with an explicit Active Mode status bar + Switch button locked (scoped to the `antigravity` profile) while Antigravity Global Model Routing is active, and added a 1-click **Worker Subagent** disable toggle (`ask_gemini`).
- **Request-Triggered Auto-Delete & Human-Only Clear ALL Conversations** (`src/gateway/{native-conversation-cleanup,conversation-auto-cleanup,app,state}.mjs`, `src/admin-v2/app.js`, `extensions/{mcp,cli,pi,openclaw,opencode}/*`, `README*.md`):
  - Enabled request-triggered background auto-deletion of retired non-temporary conversations by default (`autoDeleteConversations: true`, zero long-running background daemon) with active-turn and prefix-cache guards.
  - Added human-only **Clear ALL Conversations** (two-step confirmation + count preview + mutual exclusion & identity binding) in Admin Panel, CLI (`gemini-app clear-conversations`), Pi (`/gemini-clear-conversations`), and MCP App UI (strictly non-model-callable).
  - Updated READMEs (EN / zh-HK / zh-CN) to transparently document upstream Gemini History storage and automatic cleanup behavior.
- **`gemini-auto` Promotion, 60m/3h Prefix Cache TTL & Historical Media 1014 Reuse** (`src/openai-contract.mjs`, `src/gateway/{continuation-cache,continuation-turn,app}.mjs`, `extensions/*`):
  - Promoted `gemini-auto` with 1014 Prefix Cache support, increased Prefix Cache TTL to `60m` idle / `3h` total, and enabled 1014 prefix cache hits on follow-up turns after historical user/tool media turns without re-uploading media bytes.
  - Retired `gemini-helium-low` and `gemini-flash-lite` as published models (kept as aliases to `gemini-auto`).
- **OAuth Token-Exchange Proxy & Timeout Hardening (#52 — thanks `@Gruu6y`)** (`native-wire/oauth-loopback.mjs`, `extensions/mcp/auth.js`, `src/gateway/accounts.mjs`):
  - Properly classified OAuth token-exchange transport errors, body-read timeouts, and non-object JSON responses with actionable diagnostics.
  - Fixed `NO_PROXY` IPv6 matching and extended MCP OAuth callback wait timeout for slower interactive browser logins.
- **Test Architecture & Hygiene**:
  - Refactored all 21 large test monoliths (>1,000 lines) into focused `<= 650`-line modules with shared fixtures in `test/helpers/`, isolated temp `HOME` across extension tests, and added `docs/ARCHITECTURE.md`.

## 1.18.0 — 2026-12-20

### `gemini-helium` & `gemini-helium-low`, Upstream Explicit-Mode Fix, Confirmed Gemini History & Memory Controls, RAM Prefix Cache Admin Page, and Opt-In Version Checks (Fixes #54, #55, #56; includes #50, #51) (`pi-gemini-app@0.1.33`, `openclaw-gemini-app@0.1.29`, `opencode-gemini-app@0.1.25`, `mcp-gemini-app@0.1.24`, `gemini-app-cli@0.1.18`, `agy-gemini-app@0.2.6`)

> **Important Upstream Behaviour Change (Gemini History Required for Explicit Models)**: Google upstream now forces Auto model selection (`mode 6`) whenever `temporaryChat` is set OR the Google account's **Gemini Apps Activity (History)** is turned off. Starting in `v1.18.0`, explicit models (`gemini-neon`, `gemini-helium`, `gemini-helium-low`, `gemini-carbon`) no longer send `temporaryChat` so upstream honors the requested model instead of returning `502 MODEL_DOWNGRADE_REJECTED` (`#54`, `#55`). Because turns on explicit models are saved in Gemini History, we recommend dedicated accounts / self-hosted setups and now expose confirmed in-app History ON/OFF controls plus a Google My Activity auto-delete link.

- **`gemini-helium` Primary & `gemini-helium-low` Free-Tier FAST Model (#55, #56 — thanks `@hiolkl`, `@HashemShepard`)** (`src/openai-contract.mjs`, `src/native-provider.mjs`, `src/gateway/*`, `extensions/{pi,openclaw,opencode,mcp,cli}/*`):
  - Promoted `gemini-helium` as the canonical FAST model ID (keeping `gemini-hydrogen` as a compatibility alias) with strict FAST/Helium attribution verification.
  - Added **`gemini-helium-low`**: the same FAST (mode `1`) wire request pinned to thinking level `1` with advisory `128000` context budget and `reasoning: false` (caller `thinking_level` / `reasoning_effort` hints are ignored, not rejected; `native_search` / `native_youtube` stay disallowed).
  - Kept published `gemini-helium` (`thinking_level: 2`, `256k`) off confirmed Free accounts (`HELIUM_EXCLUDED_TIERS = ['free']`, `publishedModelRoutingAllowed()`); Free-only Gateway pools now fail fast with `400 MODEL_REQUIRES_PAID_PLAN` naming `gemini-helium-low`, while standalone extensions list `FREE_TIER_MODELS = ['gemini-auto', 'gemini-helium-low']` (default `gemini-auto`).
  - Shared one `providerStates` verification record per wire identity (`providerStateKey()`) and unified `MODEL_ATTRIBUTION` / `ATTRIBUTION_TESTS` in `src/openai-contract.mjs`.
- **Explicit-Mode Routing Fix, Veo Temporary Chat, Auto Search & Confirmed Gemini History / Memory Controls (#54 — thanks `@Alex-955`)** (`src/gateway/{subscription-transport,accounts,app,native-video-generation}.mjs`, `src/admin-v2/app.js`, `extensions/mcp/{tools,account-app}.js`, `extensions/{pi,openclaw,opencode,cli}/*`):
  - Stopped sending `temporaryChat` for explicit models (`gemini-neon`, `gemini-helium`, `gemini-helium-low`, `gemini-carbon`) so single-turn requests no longer silently downgrade to Auto (`#54`, `#55`).
  - Moved **Veo MP4 & GIF** video generation (`startNativeVideoGeneration` and `pollNativeVideoTurn`) to `temporaryChat: true` so video generation works even with Gemini History off and requires no post-turn `DeleteConversation` cleanup.
  - **`native_search` with named models**: requests naming `gemini-neon` / `gemini-argon` / `gemini-helium` / `gemini-hydrogen` now run as `gemini-auto` and return the grounded answer with citations instead of failing with `502 MODEL_DOWNGRADE_REJECTED`.
  - **Confirmed Gemini History & Memory Controls**: added read-only `fetchGoogleHistory` / `fetchGoogleMemory` diagnostics with `History OFF` warnings across Admin, CLI, Pi, and MCP, plus explicit confirmed toggles — Gateway Admin per-account & bulk `Turn on all (N)` (`PATCH /admin/api/accounts/:id/history`, CSRF + Same-Origin + `confirmed: true` + read-back verification + `continuationCache` eviction), Admin/MCP confirmed Memory OFF control (`set_memory`), and MCP App / `agy-gemini-app` Direct-OAuth 2-step confirmed `set_history` toggle (app-only, blocked in Gateway mode).
- **RAM-Only Prefix Cache Admin Page & Default-ON Prefix Caching** (`src/admin-v2/app.js`, `src/gateway/{continuation-cache,app}.mjs`, `README*.md`):
  - Enabled prefix caching by default and added a dedicated **Prefix Cache** page in Admin Panel showing live stats, bounded commit-rejection reasons, per-account **Clear**, and a direct Google My Activity auto-delete link.
  - Updated READMEs (EN / zh-HK / zh-CN) and plugin docs with concise dedicated-account & self-hosting guidance.
- **Opt-In Version Checks (Notify Only, Never Installs)** (`src/gateway/update-check.mjs`, `src/gateway/app.mjs`, `src/admin-v2/app.js`, `extensions/{pi,openclaw,opencode,mcp,cli}/*`, `docs/OPERATIONS.md`):
  - Added read-only public release metadata checks (GitHub `releases/latest` for Gateway; npm `latest` for extensions) with `credentials: 'omit'`, `redirect: 'error'`, 5s timeout, 256 KiB cap, 24h cache / 60s manual cooldown, and strict `MAJOR.MINOR.PATCH` parsing.
  - Exposed **Settings → Gateway updates** (`POST /admin/api/updates/check`) in Admin Panel, **Bridge runtime updates** (`check_updates`) in the MCP panel, `gemini-app check-update [--json]` in CLI, and opt-in `GEMINI_APP_CHECK_UPDATES=1` notifications across Pi, OpenClaw, OpenCode, and MCP.
- **Image, Routing, Promotion & Compatibility Fixes (#50, #51 — thanks `@WhiteBr1ck`)** (`src/image-input.mjs`, `src/prompt-tool-schema.mjs`, `src/gateway/*`, `extensions/*`, `scripts/probe-*.mjs`):
  - Stripped harmless trailing metadata from valid PNG/JPEG/WebP containers and shared a validated image cache helper (`#50`).
  - Added bounded startup env overrides for aggregate prompt tool declaration limits (`#51`).
  - Redeemed full-size images while preserving validated previews when upscale is unavailable; kept confirmed Jio promotions off Carbon and high-resolution image routes.
  - Hardened `/mcp` to be session-less, prioritized prefix-cache cursor accounts with session-affinity fallback, hardened retry identity pinning, `native_youtube` verification, OpenCode SSE bypass accounting, and excluded disabled accounts from `gemini_quota` pool summaries.
  - Added read-only upstream diagnostic probe scripts (`npm run probe:history-tempchat`, `npm run probe:account-models`).

## 1.17.1 — 2026-12-17

### Prefix Cache `store: false` Support, Configurable Capacity & Bypass Reasons, Image `detail: high/low`, OpenCode V1 Options & 600s Timeout, HTTP/2 GOAWAY/PING Hardening, and Admin Login Security (Fixes #46, #47, #48, #49) (`pi-gemini-app@0.1.32`, `openclaw-gemini-app@0.1.28`, `opencode-gemini-app@0.1.24`, `mcp-gemini-app@0.1.23`, `gemini-app-cli@0.1.17`, `agy-gemini-app@0.2.5`)

> **Behaviour / Contract Change (`store: false` with Opt-in Prefix Caching)**: Previously `buildContinuationPlan()` bypassed any request carrying `store: false`, leaving Codex, Pi, and DSH sessions at `0 hits / 0 misses / 0 seeds` even when prefix caching was explicitly enabled. Starting in `v1.17.1`, enabling prefix caching (`prefixCacheEnabled` / `GATEWAY_PREFIX_CACHE=1` or plugin opt-in) overrides `store: false` for ephemeral RAM continuation cursors only (`store: true` still returns HTTP `400 UNSUPPORTED_STORE`). Cursors remain RAM-only, scoped per API key (Gateway) or per active OAuth account/loader (standalone plugins), reusable for up to `25` minutes idle or `60` minutes total, and store no retrievable responses. Existing deployments that already enabled prefix caching will begin seeding/hitting `store: false` turns after upgrading; leave prefix caching off when a client requires zero ephemeral cursor retention.

- **Opt-in Prefix Caching for `store: false`, Configurable Cursor Bounds & Bypass Reason Header (#46, #47, #48 — thanks `@lanhui100`, `@qq101251`, `@easonwong2026-del`)** (`src/gateway/continuation-cache.mjs`, `src/gateway/continuation-turn.mjs`, `src/gateway/app.mjs`, `src/gateway/request-resumption.mjs`, `src/gateway/response-delivery.mjs`, `src/gateway-server.mjs`, `src/admin-v2/app.js`, `compose.yaml`, `.env.example`, `docs/{API_SUPPORT,LOCKS_AND_LIMITS,OPERATIONS}.md`):
  - Added bounded startup capacity env vars `GATEWAY_PREFIX_CACHE_MAX_ENTRIES` (`1–1024`, default `128`) and `GATEWAY_PREFIX_CACHE_MAX_PER_OWNER` (`1–maxEntries`, default `min(8, maxEntries)`) — forwarded by `compose.yaml` and validated fail-fast at startup — so single-key and fronting-proxy deployments can use the full global LRU capacity without weakening `owner = API key ID` isolation or key revocation.
  - Removed the `body.store === false` bypass from `buildContinuationPlan()`, surfaced `bypasses`, `evictions`, and per-API-key cursor caps in Admin Settings live stats (EN / zh-HK / zh-CN), and removed unconditional fixed weekly-quota percentage claims from UI/README copy.
  - Added a fixed low-cardinality `X-Gemini-Prefix-Cache-Reason` header (`invalid_request`, `native_search`, `native_youtube`, `response_format`, `unsupported_model`, `media`, `tool_id_collision`, `trailing_assistant`) on `bypass` responses across Gateway and OpenCode (V1 JSON/SSE + V2 bridge), and implemented `SharedResponse.removeHeader()` so resumable early keepalive SSE headers cleanly strip tentative prefix-cache and attempt headers.
- **Accept Standard OpenAI Image `detail: "high" | "low"` Hints (#47 — thanks `@qq101251`)** (`src/image-input.mjs`, `extensions/opencode/media.js`, `docs/API_SUPPORT.md`):
  - Exported shared `isSupportedImageDetail()` accepting `"auto"`, `"high"`, `"low"`, or omission across Chat, Responses (including `function_call_output` from Codex `view_image`), and OpenCode inline media wrappers. Valid hints normalize to `"auto"` without altering image bytes or weakening validation; invalid details and corrupt images still fail closed with HTTP `400`.
- **OpenCode V1 Host Plugin Options & Configurable 10s–600s Request/Bridge Timeout (#47, #49 — thanks `@qq101251`, `@easonwong2026-del`)** (`extensions/opencode/{index,auth,fetch,v2,README}.js`):
  - Updated V1 `GeminiAppOpenCodePlugin(input = {}, options = {})` to forward explicit boolean `options.prefixCache`, boolean `options.streamThoughts`, and bounded `options.timeoutMs` into `createOpenCodeAuthHook()` while preserving precedence (`provider.options > host plugin options > env defaults`).
  - Added `GEMINI_OPENCODE_TIMEOUT_MS` (`10,000–600,000 ms`, default `300,000 ms`, invalid values fall back cleanly) across V1 `fetch.js` (including a shared request-wide deadline on non-streaming JSON matching SSE `REQUEST_DEADLINE → 504`) and V2 `provider.settings.timeout`.
- **HTTP/2 `GOAWAY` vs `RST_STREAM` Provenance & Idle-Gated Keepalive `PING`** (`src/gateway/native-transport.mjs`, `src/gateway/native-evidence.mjs`, `src/native-provider.mjs`, `src/gateway-server.mjs`, `src/admin-v2/app.js`, `docs/OPERATIONS.md`, `.env.example`):
  - Attached the HTTP/2 `goaway` listener unconditionally so session-level `GOAWAY` (including `GOAWAY(11, "too_many_pings")` and `GOAWAY(0, lastStreamID=0)`) is distinguished from stream-level `RST_STREAM` and TCP drops in `nativeEvidence` and Admin error diagnostics (`http2GoawayCode`, `http2GoawayReason`, `http2FailureScope`, `pingSentCount`, `lastApplicationDataAgoMs`, `transportElapsedMs`).
  - Changed keepalive `PING` from fixed-phase `setInterval` to a self-rescheduling `setTimeout` gated on inbound `HEADERS`/`DATA` (actively streaming turns send `0` PINGs while silent thinking turns keep the `15s` cadence), and added `GATEWAY_HTTP2_PING_INTERVAL_MS` (`0` disables, `1000–300000 ms`, fail-fast at startup).
- **Admin Login Security & Event-Loop Unblocking + Turn-Slot Refactor** (`src/gateway/security.mjs`, `src/gateway/state.mjs`, `src/gateway/app.mjs`):
  - Replaced global 1024-entry admin login lockout with fail-open LRU eviction per address (refreshing MRU on both failed and throttled hits without extending the fixed 60s window) and moved `verifyRuntimePassword()` / `verifyPassword()` / `Security.login()` off the event loop onto async `crypto.scrypt` with pre-await budget reservation.
  - Unified active turn-slot release and deferred session invalidation in `src/gateway/app.mjs`.

## 1.17.0 — 2026-12-17

### MCP/Antigravity Gateway Connection Mode, Standalone Plugin Opt-in Prefix Caching, Tier-Conservation & Image Quality Pool Routing, Opt-in Thought Streaming, Native Search `auto` Mode, OpenCode Magpie Compatibility, and `256k` Advisory Context Window (Fixes #39, #41, #42, #43, #45) (`pi-gemini-app@0.1.31`, `openclaw-gemini-app@0.1.27`, `opencode-gemini-app@0.1.23`, `mcp-gemini-app@0.1.22`, `gemini-app-cli@0.1.16`, `agy-gemini-app@0.2.4`)
- **MCP & Antigravity Gateway Connection Mode** (`extensions/mcp/{gateway-client,account-app,settings,tools}.js`, `src/gateway/mcp-core.mjs`, `test/mcp-gateway-mode.test.mjs`):
  - Added optional **Gateway Connection Mode** in `mcp-gemini-app` and the `agy-gemini-app` MCP App panel so Antigravity and MCP clients can route through a self-hosted `gemini-app2api` gateway multi-account pool (preserving full Nano Banana image, Lyria music, Veo video/GIF, Search, YouTube, and Worker capabilities) with per-tier aggregated pool quota, deterministic quota window sorting, silent background auto-refresh, and strict OAuth/credential isolation.
- **Unified Opt-in Stateless Robin Prefix Caching Across Standalone Coding-Agent Plugins (#45)** (`src/gateway/continuation-turn.mjs`, `src/gateway/continuation-cache.mjs`, `src/gateway/app.mjs`, `extensions/opencode/{fetch,auth,v2}.js`, `extensions/pi/{stream,provider}.js`, `extensions/openclaw/{stream,index,openclaw.plugin.json}`, `test/plugin-prefix-cache.test.mjs`):
  - Extracted the request-scoped Robin `temporaryChat: true` continuation coordinator (`createContinuationTurn`) shared by Gateway, `opencode-gemini-app` (V1 & V2), `pi-gemini-app`, and `openclaw-gemini-app`.
  - Enabled strictly opt-in (default OFF, host-agnostic): `GEMINI_OPENCODE_PREFIX_CACHE=1` / `provider.options.prefixCache: true` (OpenCode), `GEMINI_PI_PREFIX_CACHE=1` (Pi, honoring per-request `cacheRetention: "none"`), and `GEMINI_OPENCLAW_PREFIX_CACHE=1` / plugin config `prefixCache: true` (OpenClaw).
  - Enforces canonical normalization (`normalizeChatRequest` + `preNormalized: true`), strict per-account credential isolation & fail-closed fallback (account epoch eviction on logout/switch in OpenCode, bounded OAuth refresh lineage in Pi, single-snapshot `requestAuth` v1 + `assertCurrent()` verification in OpenClaw), accurate full/cached token accounting for host auto-compaction, and live-verified quota savings on long multi-turn coding sessions.
- **Lowest-Sufficient-Tier-First Gateway Pool Routing** (`src/gateway/provider-state.mjs`, `src/gateway/pool.mjs`, `src/gateway/app.mjs`, `src/gateway/mcp-core.mjs`, `docs/API_SUPPORT.md`, `test/gateway-subscription.test.mjs`, `test/native-{image,music,video}-generation.test.mjs`):
  - Added centralized `confirmedSubscriptionTier()` and `defaultPreferTierOrderForModel()` (`lowest_first`: `free → plus → unknown → pro → ultra`) so Gateway pools conserve scarce paid quotas while automatically spilling over when lower tiers are busy or quota-paced:
    - `gemini-hydrogen`, `gemini-flash-lite`, `gemini-auto`, Lyria 3.5 (`/v1/music/generations`), and Standard Images (`quality="standard"`): `Free → Plus → Unknown → Pro → Ultra` (with active session & prefix-cache affinity preserved on multi-turn chat).
    - Veo (`/v1/videos/generations`): excludes confirmed Free and routes `Plus → Unknown → Pro → Ultra` to preserve Pro quotas for Neon, Carbon, and 2K images.
- **Tier-Aware Image `quality` Routing (`auto` / `high` / `hd` / `standard`)** (`src/gateway/native-image-generation.mjs`, `src/gateway/subscription.mjs`, `src/gateway/pool.mjs`, `src/gateway/app.mjs`, `src/gateway/mcp-core.mjs`, `extensions/mcp/{gateway-client,tools}.js`, `test/native-image-generation.test.mjs`):
  - Added OpenAI-compatible `quality` parameter on `/v1/images/generations`, HTTP `/mcp`, and standalone `mcp-gemini-app`: `"auto"` (default: prefers confirmed 2K Pro/Ultra accounts with graceful 1K fallback), `"high"`/`"hd"` (strictly requires confirmed Pro/Ultra accounts without silent 1K downgrade), and `"standard"` (prefers 1K Free/Plus accounts); acknowledged via `X-Gemini-Image-Quality` and `X-Gemini-Image-Quality-Routing` headers while keeping REST JSON OpenAI SDK schema-clean.
- **Opt-in Verified Field-`12.1` Thought Streaming (#43, #39)** (`src/native-provider.mjs`, `src/gateway/app.mjs`, `src/gateway/response-delivery.mjs`, `extensions/pi/{stream,provider}.js`, `extensions/opencode/{fetch,auth,v2}.js`, `test/gateway-pi-thinking.test.mjs`, `test/pi-extension.test.mjs`, `test/opencode-extension.test.mjs`):
  - Added opt-in live thought streaming (default OFF to preserve pre-output automatic recovery) via `GATEWAY_CHAT_STREAM_THOUGHTS=1`, `GEMINI_PI_STREAM_THOUGHTS=1` + `/gemini-thoughts`, and `GEMINI_OPENCODE_STREAM_THOUGHTS=1` / `provider.options.streamThoughts: true`.
- **Native Search `auto` Mode & Configurable Prompt Budget (#41, #42)** (`src/openai-contract.mjs`, `src/native-provider.mjs`, `src/gateway/app.mjs`, `src/gateway-server.mjs`, `test/gateway-native-search-api.test.mjs`):
  - Added `native_search: "auto"` (let upstream decide when to ground) and configurable `GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES` (up to `4 MiB`).
- **OpenCode Magpie Host Compatibility, 5-Modality Media & Quota Hook (#39)** (`extensions/opencode/{auth,fetch,media,models,icon,v2}.js`, `test/opencode-extension.test.mjs`):
  - Added Magpie host metadata (`provider.api`, `baseURL`, reasoning effort `variants`, `x-magpie-effort`, inlined PNG icon), `auth.usage()` quota reporting, 5-modality user media normalization (image/audio/video/PDF), and hardened shared OAuth refresh cancellation & post-persist logout guards.
- **`256k` Advisory Context Window & Formal Written Traditional Chinese (`書面語`)**:
  - Lowered default advisory `contextWindow` from `512,000` to `256,000` for `gemini-neon`, `gemini-carbon`, and `gemini-hydrogen` across Gateway, Pi, OpenClaw, OpenCode, and docs (leaving the `4 MiB` hard ceiling unchanged).
  - Standardized all Traditional Chinese (`zh-HK`) UI strings and documentation to formal written Chinese (`書面語`) and added GitHub Sponsors configuration.

## 1.16.3 — 2026-12-16

### MCP Protocol Revision `2025-11-25` Support (Fixes #38) (`pi-gemini-app@0.1.30`, `openclaw-gemini-app@0.1.26`, `opencode-gemini-app@0.1.22`, `mcp-gemini-app@0.1.21`, `gemini-app-cli@0.1.15`, `agy-gemini-app@0.2.3`)
- **Accept `MCP-Protocol-Version: 2025-11-25` on Streamable HTTP & Stdio MCP (Fixes #38)** (`src/gateway/mcp-core.mjs`, `docs/API_SUPPORT.md`, `test/gateway-mcp-http.test.mjs`):
  - Added `'2025-11-25'` to `SUPPORTED_MCP_PROTOCOL_VERSIONS` (making it the default negotiated revision while continuing to support `'2025-06-18'`, `'2025-03-26'`, and `'2024-11-05'`, and continuing to fail closed with `400 UNSUPPORTED_MCP_PROTOCOL_VERSION` on unsupported protocol headers) so clients like OpenCat and current MCP Streamable HTTP clients connect cleanly to `POST /mcp` and standalone `mcp-gemini-app`.

## 1.16.2 — 2026-12-16

### Hotfix: Recover Stalled Image & Music Streams (`complete_grace` / `asset_idle`), Preserve Timeout Phase Diagnostics, Share I2I Upload Recovery & `blobCache`, and Close Post-Commit Double-Burn Gaps (`pi-gemini-app@0.1.29`, `openclaw-gemini-app@0.1.25`, `opencode-gemini-app@0.1.21`, `mcp-gemini-app@0.1.20`, `gemini-app-cli@0.1.14`, `agy-gemini-app@0.2.2`)
- **Recover Stalled Robin `ProcessQuery` Image & Music Turns** (`src/gateway/native-media-turn.mjs`, `src/gateway/native-image-generation.mjs`, `src/gateway/native-music-generation.mjs`, `test/native-image-generation.test.mjs`, `test/native-music-generation.test.mjs`):
  - Fixed frequent `[NATIVE_TURN_TIMEOUT] NATIVE_TURN_TIMEOUT` failures during image (and music) generation — especially on parallel image-to-image (I2I) turns — where Google's Robin `ProcessQuery` HTTP/2 stream delivered the generated asset and `completed=true` (field `9 = 1`) but lingered open without sending HTTP/2 `END` until the full `timeoutMs` (180s) expired (live-reproduced and verified end-to-end).
  - Extracted shared `consumeNativeMediaTurn()` with single-pending `iterator.next()`, 2s `complete_grace` after `completed=true` (honoring latest snapshot text state so progress text → placeholder → delayed real asset never aborts early, and checking requested `mp3`/`mp4` format readiness on music), conservative 15s `asset_idle` reset only on meaningful asset progress (ignoring repeated/heartbeat frames), and explicit `exitReason` (`wire_end` / `complete_grace` / `asset_idle`) without forging `grpcStatus = 0`.
- **Actionable Timeout Phase Diagnostics & Deduplicated `/mcp` Error Formatting** (`src/gateway/app.mjs`, `src/gateway/native-media-turn.mjs`):
  - Replaced bare `NATIVE_TURN_TIMEOUT` overwrites in `executeCommittedNativeMedia()` with non-sensitive phase diagnostics (`auth`, `upload`, `open`, `pre_frame`, `generating`, `post_asset`, `post_complete`, `download`, `download_auth_refresh`, `frameCount`, `modelCompleted`, `wireEnded`, `exitReason`, `generationCommitted`) and clear human-readable timeout messages, and fixed `/mcp` error formatting so duplicated `[NATIVE_TURN_TIMEOUT] NATIVE_TURN_TIMEOUT` strings are never emitted.
  - Wrapped both initial and `forceRefresh` OAuth calls in `awaitWithAbort()` so stalled OAuth refreshes respect the request deadline and preserve committed timeout semantics instead of converting into generic 502 errors.
- **Shared I2I Reference-Image Upload Recovery & `blobCache`** (`src/gateway/image-upload.mjs`, `src/native-provider.mjs`, `src/gateway/native-image-generation.mjs`, `src/gateway/app.mjs`, `extensions/mcp/tools.js`):
  - Extracted `resolveNativeImageAttachments()` from `NativeDirectProvider` so Chat, Gateway I2I, and standalone MCP I2I share per-account `blobCache` reuse, intra-batch deduplication, partial slot preservation via `onUploaded`, bounded `NATIVE_IMAGE_UPLOAD_RESET` retry (`concurrency: 1`), and pre-frame/pre-commit stale-blob cache eviction (live-verified `1223ms` cold upload → `1–3ms` warm cache hits on parallel I2I turns).
- **Tightened Post-Commit Quota Replay Boundaries** (`native-wire/robin-current.mjs`, `src/gateway/app.mjs`, `src/gateway/native-image-generation.mjs`, `extensions/mcp/tools.js`):
  - Separated `hasGeneratedImageEvidence` in `decodeGeneratedImagesDetailed()`, stamped `generationCommitted: true` inside `pool.run()`'s callback before `pool.planRetry()` runs, wrapped all Phase-2 image download exits in `ensureCommittedError()`, and marked `MCP_IMAGE_RESPONSE_TOO_LARGE` and standalone MCP post-commit Image/Music cancel/save errors with `generationCommitted: true` / `retryable: false`.
- **Parallelized Local Test Runners** (`scripts/run-parallel.mjs`, `scripts/run-current-contract.mjs`, `scripts/run-offline-product.mjs`, `test/browser/playwright.config.mjs`, `package.json`):
  - Added parallel test/stage runners (`test:release`, `test:prerelease`, `test:prerelease:nodocker`, Playwright workers, parallel current-contract), cutting full non-Docker pre-release verification from ~168s to ~45s.

## 1.16.1 — 2026-12-15

### Native Veo Animated GIF Generation (`format: "mp4" | "gif"`) and Trilingual MCP App Account UI (`EN` / `繁` / `简`) with SEP-1865 `hostContext.locale` Auto-Detection (Fixes #34) (`pi-gemini-app@0.1.28`, `openclaw-gemini-app@0.1.24`, `opencode-gemini-app@0.1.20`, `mcp-gemini-app@0.1.19`, `gemini-app-cli@0.1.13`, `agy-gemini-app@0.2.1`)
- **Native Veo Animated GIF Generation Across Gateway, MCP, CLI & Antigravity Plugin** (`native-wire/robin-current.mjs`, `native-wire/consumer-tool-codec.mjs`, `native-wire/robin-video.mjs`, `src/gateway/native-transport.mjs`, `src/gateway/native-video-generation.mjs`, `src/gateway/mcp-core.mjs`, `extensions/mcp/tools.js`, `extensions/cli/cli.js`, `extensions/antigravity/rules/AGENTS.md`, `test/native-video-generation.test.mjs`):
  - Added `CapabilityType.GENERATED_GIF_RENDERING_SUPPORT` (`824`) and `VIDEO_FORMAT_COMPANION_IDS` (`gif: 66`, packed `[16|17, 66]` in `client_input_companion_selection` field `35.1`) to enable native Veo animated GIF output alongside `16:9` / `9:16` MP4.
  - Extended `decodeGeneratedVideosDetailed` / `decodeConversationTurnVideosDetailed` to extract completed `image/gif` artifacts from both `MessageNode` field `21` (`ImageGenerationBlock`, preferring full-resolution `download_url` field `2` and `field 13.2.4` metadata fallback while ignoring non-GIF images) and `VideoAvailable.animated_image` (`field 38 -> 1 -> 1 -> 9 -> 1`), enforcing strict format isolation between `mp4` and `gif` requests.
  - Added `format: "mp4" | "gif"` across Gateway `POST /v1/videos/generations`, Gateway `POST /mcp` & standalone `mcp-gemini-app` (`gemini_generate_video`, with inline `image/gif` preview on standalone MCP and `gemini-gif-*.gif` auto-naming), and `gemini-app video --format gif` CLI, with strict `lh3.googleusercontent.com/gg|gg-dl/` allowlist, `image/gif` / `GIF89a` validation, committed retry boundaries, and best-effort `DeleteConversation` cleanup (live-verified end-to-end against Google upstream).
- **Trilingual MCP App Account UI (`EN` / `繁` / `简`) with SEP-1865 `hostContext.locale` Detection (Fixes #34)** (`extensions/mcp/account-app.js`, `test/mcp-extension.test.mjs`):
  - Added an 85-key zero-dependency trilingual dictionary (`en`, `zh-HK`, `zh-CN`) and deterministic BCP-47 locale parser (`resolveAccountAppLocale`, script-over-region precedence, POSIX-safe, deterministic English default without reading `navigator.language`).
  - Wired SEP-1865 `hostContext.locale` detection on `ui/initialize` and `ui/notifications/host-context-changed` (preserving active locale on theme-only partial updates) plus a compact header `EN` / `繁` / `简` view-scoped manual override (no `localStorage` access in sandboxed iframes), structured live-retranslatable client banners (preserving verbatim server errors), and `<details>` / callback-input / focus preservation across language switches.

## 1.16.0 — 2026-12-15

### Native Lyria 3.5 Music Generation, Native Veo Video & Image-to-Video Generation, Native PDF (`application/pdf`) Input, HTTPS Proxy SNI & ToS Diagnostics/UX Fixes, Neutral `'node'` Outbound User-Agent, and Plugin/MCP Context Reduction (Fixes #31, #32, #33, #35, #36, #37) (`pi-gemini-app@0.1.27`, `openclaw-gemini-app@0.1.23`, `opencode-gemini-app@0.1.19`, `mcp-gemini-app@0.1.18`, `gemini-app-cli@0.1.12`, `agy-gemini-app@0.2.0`)
- **Native Lyria 3.5 Music Generation Across Gateway, MCP, CLI & Antigravity Plugin** (`src/gateway/native-music-generation.mjs`, `src/gateway/contribution-media-download.mjs`, `native-wire/robin-current.mjs`, `native-wire/consumer-tool-codec.mjs`, `src/gateway/app.mjs`, `src/gateway/mcp-core.mjs`, `extensions/mcp/{settings,tools}.js`, `extensions/cli/cli.js`, `test/native-music-generation.test.mjs`):
  - Added single-source-of-truth native Lyria 3.5 music generation (`lyria` / `lyria-3.5`) with `temporaryChat: true`, MP3 audio or MP4 video with generated 1024×1024 album cover art, strict `contribution.usercontent.google.com/download` + `lh3.googleusercontent.com/gg-dl/` origin allowlists (`redirect: 'error'`), bounded MP3/MP4 container validation, and committed `generationCommitted` / `X-Should-Retry: false` retry boundaries.
  - Exposed on Gateway extension endpoint `POST /v1/music/generations`, Gateway `POST /mcp` (`gemini_generate_music`), standalone `mcp-gemini-app` (`gemini_generate_music` + live Antigravity panel switch), and `gemini-app music` CLI (`--format mp3|mp4`, `--cover`, `-o` / `-o -`, `--json`).
- **Native Veo Video Generation & Image-to-Video (I2V / R2V) Across Gateway, MCP, CLI & Antigravity Plugin** (`native-wire/robin-video.mjs`, `src/gateway/native-video-generation.mjs`, `native-wire/consumer-tool-codec.mjs`, `src/gateway/app.mjs`, `src/gateway/mcp-core.mjs`, `extensions/mcp/{settings,tools}.js`, `extensions/cli/cli.js`, `test/native-video-generation.test.mjs`):
  - Added single-source-of-truth native Veo MP4 video generation (`veo` / `veo-3`, `16:9` landscape & `9:16` portrait, optional thumbnail download, paid Google AI Plus/Pro/Ultra routing excluding confirmed Free accounts) using verified mobile `MediaGenContext` + `/GetConversationTurn` async polling, typed native-tool isolation, irreversible `generationCommitted` boundaries, and best-effort `DeleteConversation` cleanup in `finally`.
  - Added Veo Image-to-Video / Reference-to-Video support (up to 3 reference images via shared `normalizeReferenceImages()` + pre-commit `image-upload.mjs`, live-verified against Google Veo) on Gateway `POST /v1/videos/generations`, Gateway `POST /mcp` (blocking local paths against LFI), standalone `mcp-gemini-app` (`gemini_generate_video`), and `gemini-app video -r/--reference` CLI.
- **Native PDF (`application/pdf`) Input Across Gateway, MCP & CLI** (`native-wire/robin-current.mjs`, `src/image-input.mjs`, `src/openai-contract.mjs`, `src/gateway/continuation-cache.mjs`, `src/gateway/mcp-core.mjs`, `extensions/mcp/tools.js`, `extensions/cli/cli.js`, `test/gateway-image-input.test.mjs`, `test/cli-extension.test.mjs`):
  - Added binary-verified `Blob.file_type = 11` (`FILE_TYPE_PDF`) wire encoding with synthetic `document-N.pdf` attachment names (caller filenames are never interpolated into prompts or wire names), bounded structural `%PDF-[12].[0-7]` + `%%EOF` validation (up to `20 MiB` per file, shared `256 MiB` cumulative preload & request budget, zero external decompression/parser), per-account blob cache reuse, and exclusion from the 258-token image estimate and continuation cache.
  - Supported on Chat Completions (`type: "file"`, inline `data:application/pdf;base64,...`), Responses API (`type: "input_file"`), Gateway HTTP `/mcp` & standalone MCP `ask_gemini.documents` (with LFI block on HTTP `/mcp` and `O_NOFOLLOW` regular-file reads on standalone stdio), and `gemini-app ask --pdf` CLI (live-verified against Google upstream).
- **MCP App UI, Proxy TLS, ToS Diagnostics, Context Footprint & Neutral Outbound User-Agent Fixes (Fixes #31, #32, #33, #35, #36, #37)** (`src/gateway/outbound-proxy.mjs`, `src/gateway/terms.mjs`, `src/gateway/image-download.mjs`, `extensions/mcp/{account-app,auth,tools}.js`, `extensions/antigravity/{rules,skills,agents}`, `src/gateway/mcp-core.mjs`, `extensions/*/auth.js`):
  - **#36**: Fixed `https://` outbound proxy `createConnectTunnel()` TLS `servername` (validating against proxy host rather than CONNECT target, RFC 6066 IP-literal safe) and wired `tunnel`/`socket` error forwarding in `fetchWithProxy()`.
  - **#35**: Separated underlying socket early close (`TOS_STREAM_CLOSED_EARLY`) from peer HTTP/2 `RST_STREAM` (`TOS_STREAM_RESET` + `rstCode`), preserved `termsEvidence` in `acceptTermsNow()`, raised MCP App ToS RPC timeout to 35s, and tucked unconfirmed local ToS receipt into a collapsible `<details>` block.
  - **#31 & #32**: Removed auto-launch `openExternalUrl()` on Sign In so users choose **Open Google Sign-In** or **Copy Link**, and added a 3-tier Copy Link fallback (`clipboard.writeText` → offscreen `<textarea>` `execCommand('copy')` → flowId-pinned readonly `<input>`).
  - **#33**: Reduced always-on `agy-gemini-app` plugin & MCP tool-schema context footprint by ~34% (`11,519 → 7,625` bytes / `~1,113` tokens saved per turn) while preserving all explicit Gemini App routing & privacy invariants, fixing `ask_gemini.model` default wording, and marking `gemini_youtube` as non-temporary chat with best-effort cleanup.
  - **#37**: Replaced project-branded `'gemini-app2api/1.0'` with Node's built-in runtime token `'node'` across all Google upstream transports, ToS field `4`, and isolated third-party image downloads, added validated optional `GEMINI_USER_AGENT` override (with one-time sanitized stderr warning on invalid values), and centralized `fetchWithProxy()` User-Agent injection across direct and proxied OAuth/media requests.
  - **Non-UI Terms Disclosure & Branding**: Disclosed upfront native Gemini Terms acceptance across OpenCode `/connect`, Pi, OpenClaw, MCP, and CLI login flows (preserving `--no-accept-terms` opt-out) and unified the dragon logo across Admin V2 and extension READMEs.

## 1.15.0 — 2026-12-14

### Native Nano Banana Image Generation & Editing, Antigravity Plugin (`agy-gemini-app`) with Interactive MCP App Settings/Quota Panel, Upstream `[span_N]` Grounding Marker Stripping & Citation Alignment (Fixes #29), and `gemini-neon` Field-8 Thought-Summary Fix (Fixes #30) (`pi-gemini-app@0.1.26`, `openclaw-gemini-app@0.1.22`, `opencode-gemini-app@0.1.18`, `mcp-gemini-app@0.1.17`, `gemini-app-cli@0.1.11`, `agy-gemini-app@0.1.0`)
- **Native Nano Banana Image Generation & Reference-Image Editing Across All Surfaces** (`src/gateway/native-image-generation.mjs`, `native-wire/robin-current.mjs`, `native-wire/consumer-tool-codec.mjs`, `src/gateway/app.mjs`, `src/gateway/pool.mjs`, `src/gateway/mcp-core.mjs`, `extensions/mcp/tools.js`, `extensions/cli/cli.js`, `test/native-image-generation.test.mjs`, `test/cli-extension.test.mjs`):
  - Added single-source-of-truth native image generation & editing (`nano-banana`, `nano-banana-pro`, and Free-tier `gemini-auto`) with pinned `[1, 374, 579]` capabilities, `aspect_ratio` / OpenAI `size` mapping, up to 4 reference images (`20 MiB` each, capped by Gateway `maxRequestImages` and raw `maxPromptBytes`), strict `lh3.googleusercontent.com/gg-dl/` origin + `redirect: 'error'` authenticated downloads, and explicit Phase-1 `generationCommitted` commit boundary (`planRetry` stops failover and Gateway emits `X-Should-Retry: false` on post-image stream/download failures).
  - Exposed across Gateway `POST /v1/images/generations` (`b64_json`), Gateway `POST /mcp` (`gemini_generate_image`, inline bounded), standalone `mcp-gemini-app` (`gemini_generate_image` with create-only `O_EXCL | O_NOFOLLOW` `output_path` preflight), and `gemini-app-cli` (`gemini-app image` with `-r`, `-a`, `-o` / `-o -`, `--json`).
- **Antigravity Plugin (`agy-gemini-app`) & Interactive SEP-1865 MCP App Account/Settings UI** (`extensions/antigravity/`, `extensions/mcp/account-app.js`, `extensions/mcp/settings.js`, `extensions/mcp/auth.js`, `extensions/mcp/tools.js`, `extensions/mcp/server.js`, `extensions/mcp/cli.js`, `README*.md`, `test/mcp-extension.test.mjs`):
  - Added the standalone **`agy-gemini-app`** plugin (`extensions/antigravity/`, display name **Gemini App Bridge**, MCP namespace `agy-gemini-app_mcp`, skill `agy-gemini-app`, always-on capability routing `rules/AGENTS.md`, and bundled `gemini-app-worker` subagent) installable directly from GitHub or a local clone via `agy plugin install`.
  - Added zero-dependency SEP-1865 MCP App interactive Settings & Quota panel (`gemini_account` / `ui://gemini-app/account.html`) with one-click Google OAuth loopback + headless callback paste, signed-in Google account email display with lazy backfill (strictly memory-only on external read-only `auth.json`), post-login two-step **Accept terms** aligned with Gateway Admin V2, profile-scoped Tool Routing switches (`--profile antigravity` in `0600` `~/.gemini-app2api-mcp/settings.json` with live `notifications/tools/list_changed` and `[FEATURE_DISABLED]` enforcement), and a server-driven Worker Default Model selector (`Auto (by plan)` or explicit model).
  - Hardened account & UI transaction safety with monotonic server `stateSeq` + `quotaIncluded` (preserving loaded quota bars across settings mutations), `GetUserStatus` verified tier write-back into `authManager` so UI and Worker routing share one source of truth, snapshot-bound `(accountEpoch, serverInstanceId)` confirmation & compare-and-delete `logout`, `beforeAccept` ToS verification, and cross-process inode/`loginId` CAS guarding pending OAuth logins against stale overwrites.
- **Strip Upstream `[span_N](start_span|end_span)` Grounding Markers & Remap `url_citation` Offsets (Fixes #29)** (`src/tool-protocol.mjs`, `src/native-provider.mjs`, `src/gateway/native-search-diagnostic.mjs`, `src/gateway/native-search-citations.mjs`, `native-wire/test/tool-protocol.test.mjs`, `test/gateway-native-search-api.test.mjs`):
  - Added bounded ASCII `matchGroundingSpanMarker` (max 25-byte full / 24-byte partial prefix) inside the shared `createToolCallSplitter` (`scanInlineText` + incremental `O(n)` `safePendingPreview`), stripping prose markers monotonically across Chat Completions, Responses, MCP, CLI, and all standalone extensions while preserving inline code, fenced code blocks (`` ``` `` / `~~~`), backslash escape parity, ordinary Markdown links, raw tool-fence authorization, tool JSON arguments, and Structured Outputs (`stripGroundingSpans: !body.response_format`).
  - Added `stripGroundingSpanMarkers` backed directly by `createToolCallSplitter({ onStripSpan })`, BOM-preserving non-enumerable `INTERNAL_RAW_ANSWER` capture in `native-search-diagnostic.mjs` (reset per retry attempt), and a 3-state (`identity` / `mapped` / `unmappable`) citation remapper in `native-search-citations.mjs` so `url_citation` `start_index`/`end_index` stay accurately aligned across multibyte UTF-8 and emoji without falling back to shifted raw offsets.
- **Recognize Benign `gemini-neon` Field-8 Thought-Summary Status in `native_search` (Fixes #30)** (`src/gateway/native-search-diagnostic.mjs`, `test/gateway-native-search-diagnostic.test.mjs`, `test/gateway-native-search-api.test.mjs`):
  - Added strict structural `isThoughtSummaryStatus(statusFields)` validation in `google` mode (exact `{ 1, 6 }` wire-2 cardinality, `<= 16 KiB` non-empty strict UTF-8 round-trip text rejecting whitespace/control/BOM/format-only strings, byte-identical nested `6.1`) plus UTF-8 round-trip verification for `toolId`, fixing false-positive `502 UNSUPPORTED_NATIVE_TOOL_REPORT` responses so searched turns return `200 OK` and unsearched turns accurately return `502 NATIVE_SEARCH_NOT_OBSERVED` while keeping unclassified `field 8` shapes and `youtube_tool` strictly fail-closed.

## 1.14.3 — 2026-12-13

### Native `image/gif` Pass-Through with Bounded GIF87a/GIF89a Structural Validation (Fixes #28) (`pi-gemini-app@0.1.25`, `openclaw-gemini-app@0.1.21`, `opencode-gemini-app@0.1.17`, `mcp-gemini-app@0.1.16`, `gemini-app-cli@0.1.10`)
- **Native `image/gif` Pass-Through Across Gateway & All Extensions (Fixes #28)** (`native-wire/robin-current.mjs`, `src/image-input.mjs`, `src/gateway/image-download.mjs`, `src/gateway/mcp-core.mjs`, `extensions/pi/transcript.js`, `extensions/mcp/tools.js`, `extensions/cli/cli.js`, `docs/API_SUPPORT.md`, `docs/LOCKS_AND_LIMITS.md`, `extensions/*/README.md`, tests):
  - Added `'image/gif': 'gif'` to `NATIVE_ATTACHMENT_EXTENSIONS` and derived a shared single-source-of-truth `SUPPORTED_IMAGE_MIMES` list used by inline `data:image/...;base64,...` decoding, opt-in remote image downloading (`Accept` + `Content-Type`), and Pi/OpenClaw transcript validation, while adding `GIF87a`/`GIF89a` magic-byte and `.gif` detection in MCP and CLI local file loading.
  - Added zero-dependency, bounded `GIF87a`/`GIF89a` structural validation in `src/image-input.mjs` without LZW pixel decoding, PNG transcoding, or frame stitching: enforces header, Logical Screen Descriptor, Global/Local Color Table bounds, per-frame containment (`left + imgW <= width`, `top + imgH <= height`), LZW minimum code size (`2..8`), fixed 4-byte Graphic Control Extension (`0xF9`) structure, `MAX_GIF_BLOCKS` (`16,384`) / `MAX_GIF_SUBBLOCKS` (`262,144`) DoS caps, non-empty frame count, exact `0x3B` trailer with zero trailing smuggled bytes, and the existing `20 MiB` / `32,768 px` / `40,000,000` pixel limits.
  - Passes static and animated GIFs unchanged through Chat `image_url`, Responses `input_image`, `native_search: true`, parallel HTTP/2 `bard-storage` uploads, and per-account `blobId` caching (animated GIFs rely on upstream Google native first-frame handling; APNG, animated WebP, SVG, and `native_youtube: true` attachments remain strictly rejected).

## 1.14.2 — 2026-12-10

### Google AI Plus `gemini-neon` Plan-Gating Alignment, Confirmed `GetUserStatus` Provenance in Extensions, and `gemini-hydrogen` Search Default (`pi-gemini-app@0.1.24`, `openclaw-gemini-app@0.1.20`, `opencode-gemini-app@0.1.16`, `mcp-gemini-app@0.1.15`, `gemini-app-cli@0.1.9`)
- **Exclude Confirmed Google AI Plus Accounts from `gemini-neon` Routing & Pickers** (`src/gateway/subscription.mjs`, `src/gateway/provider-state.mjs`, `src/admin-v2/app.js`, `extensions/{pi,openclaw,opencode}/*`, `docs/ACCOUNT_LIFECYCLE.md`, tests):
  - Added single-source-of-truth `NEON_EXCLUDED_TIERS` (`['free', 'plus']`), `isNeonExcludedTier`, and `isModelExcludedForTier` in `src/gateway/subscription.mjs` so confirmed Free and Plus accounts are kept out of both `gemini-neon` and `gemini-carbon` routing (unless manually verified after the subscription snapshot), while keeping `gemini-hydrogen` and `gemini-flash-lite` eligible.
  - Unified trilingual Admin UI exclusion badges (`Requires Pro / Ultra · not routed` / `需 Pro / Ultra 方案 · 不路由`) for both `gemini-neon` and `gemini-carbon`, hid both models on Plus in Pi, OpenClaw, and OpenCode, and switched OpenClaw's Plus sign-in `defaultModel` to `gemini-app/gemini-hydrogen`.
- **Confirmed `GetUserStatus` Provenance & Plus Default Model in Standalone Extensions** (`extensions/pi/provider.js`, `extensions/mcp/tools.js`, `extensions/cli/cli.js`, `extensions/{pi,openclaw,opencode}/README.md`, tests):
  - Required `subscriptionRpc === 'GetUserStatus'` in Pi's `filterGeminiModels` so legacy unconfirmed credentials never hide Neon/Carbon before official tier confirmation.
  - Defaulted omitted `model` / `-m` on standalone MCP `ask_gemini` and CLI `gemini-app ask` (both plain and `--tools` modes) to `gemini-hydrogen` for confirmed Plus accounts while preserving explicit `-m gemini-neon` calls untouched.
- **Route `gemini_search` and CLI `search` Through `gemini-hydrogen` (Level `1`)** (`src/gateway/mcp-core.mjs`, `extensions/{mcp,cli}/README.md`, `test/gateway-mcp-http.test.mjs`, `test/mcp-extension.test.mjs`):
  - Updated `normalizeGeminiSearchArgs` so Gateway `/mcp` `gemini_search`, standalone MCP `gemini_search`, and `gemini-app search` use `gemini-hydrogen` at `thinking_level: 1` for faster web-grounded responses, lower quota usage, and full compatibility across Plus, Pro, and Ultra accounts.

## 1.14.1 — 2026-12-09

### Native Search on `gemini-neon` Thinking Levels `0` & `1` (Fixes #25) and Static User Images with `native_search` (#26) (`pi-gemini-app@0.1.23`, `openclaw-gemini-app@0.1.19`, `opencode-gemini-app@0.1.15`, `mcp-gemini-app@0.1.14`, `gemini-app-cli@0.1.8`)
- **Native Search on `gemini-neon` Levels `0` & `1` (Fixes #25)** (`src/openai-contract.mjs`, `src/gateway/native-search-diagnostic.mjs`, `src/gateway/mcp-core.mjs`, `docs/API_SUPPORT.md`, `test/gateway-reasoning-effort.test.mjs`, `test/gateway-native-search-api.test.mjs`, `test/gateway-native-search-diagnostic.test.mjs`, `test/gateway-native-youtube.test.mjs`):
  - Separated `NATIVE_SEARCH_THINKING_LEVELS` (`gemini-neon`: `[0, 1, 2]`, `gemini-hydrogen`: `[0, 1, 2]`) from `NATIVE_YOUTUBE_THINKING_LEVELS` (`gemini-neon`: `[2]`, `gemini-hydrogen`: `[0, 1, 2]`) via dedicated `isNativeYoutubeModeAllowed` and `isNativeToolThinkingPromotionAllowed` helpers, enabling `gemini-neon` (and `gemini-argon` alias) `native_search: true` at `thinking_level: 0` / `1` (`reasoning_effort`: `none` / `minimal` / `low`, accepting upstream `0 -> 1` promotion) across Chat and Responses (JSON + SSE) while keeping `thinking_level: 4` and HTTP/MCP `native_youtube` Neon levels `0`/`1` strictly rejected.
- **Static User Images with `native_search: true` (#26)** (`src/openai-contract.mjs`, `native-wire/consumer-tool-codec.mjs`, `src/gateway/native-transport.mjs`, `src/native-provider.mjs`, `src/gateway/native-search-diagnostic.mjs`, `docs/API_SUPPORT.md`, `test/gateway-image-input.test.mjs`, `test/gateway-native-search-api.test.mjs`):
  - Enabled user-role static PNG/JPEG/WebP images (`image_url` on Chat Completions, `input_image` on Responses) alongside `native_search: true` by sharing `NativeDirectProvider`'s internal `EXECUTE_NATIVE_TURN` executor (real `accountId`, `downloadImages`, `uploadImages`, per-account 15-minute `blobCache`, post-download `16 KiB` UTF-8 text verification, and single-shot stale-blob retry with per-attempt diagnostic counter reset).
  - Enforced explicit `nativeToolMode` wire validation (`'google'` vs `'youtube_tool'`) and non-retryable `ProtocolError` framing in `diagnosticTransport` so audio/video/mixed media (`400 NATIVE_SEARCH_MEDIA_UNSUPPORTED`), `native_youtube` attachments (`400 NATIVE_YOUTUBE_IMAGES_UNSUPPORTED`), and diagnostic frame rejections (including foreign tool invocations) remain strictly fail-closed.

## 1.14.0 — 2026-12-08

### Native Audio & Short Video Chat Attachments (Fixes #24), Standalone Extension Runtime Slimming (~49.5 KB), and Startup Signal Registration Hardening (`pi-gemini-app@0.1.22`, `openclaw-gemini-app@0.1.18`, `opencode-gemini-app@0.1.14`, `mcp-gemini-app@0.1.13`, `gemini-app-cli@0.1.7`)
- **Native Audio & Short Video Chat Attachments (Fixes #24)** (`native-wire/robin-current.mjs`, `src/image-input.mjs`, `src/gateway/image-upload.mjs`, `src/openai-contract.mjs`, `src/gateway/continuation-cache.mjs`, `src/gateway/request-identity.mjs`, `src/gateway/app.mjs`, `docs/API_SUPPORT.md`, `test/gateway-image-input.test.mjs`):
  - Added user-role inline audio (`input_audio` with strict canonical base64 + `format`: `mp3`, `wav`, `m4a`, `aac`, `ogg`/`opus`, `flac`, `webm`) and inline video (`video_url` with `data:video/...;base64,...` for `mp4`, `webm`, `quicktime`/`mov`, `mpeg`) support on Chat Completions (`/v1/chat/completions`), reusing the existing `bard-storage` resumable HTTP/2 upload, per-account SHA-256 `blobId` LRU cache, and `Query.attachments` wire framing (`temporaryChat: true`, `disableNativeTools: true`).
  - Added zero-dependency binary container / magic-byte validation (`400 INVALID_MEDIA_BYTES`) across all 11 supported audio/video formats, unified the single-file inline cap at `20 MiB` (matching images and Gemini API inline limits, sharing `maxRequestImages` and the `256 MiB` total decoded cap), enforced kind-isolated request-scoped decode cache lookups (`lookupValidatedCache(..., expectedKind)`), and kept `file` parts, `image_url` media smuggling, remote audio/video URLs, and `/v1/responses` media inputs fail-closed.
  - Excluded audio/video from the 258-token image estimate (`CANONICAL_IMAGE_COUNT` and `describeRequest().imageCount`), `continuation-cache`, `native_search`, and `native_youtube`.
- **Standalone Extension Runtime Decoupling** (`src/image-url.mjs`, `src/gateway/native-search-metadata.mjs`, `src/gateway/native-search-diagnostic.mjs`, `src/native-provider.mjs`, `src/gateway/app.mjs`, `extensions/mcp/tools.js`, `scripts/build-{pi,openclaw,opencode}-package.mjs`, `scripts/check-pi-package.mjs`, `test/pi-package-build.test.mjs`):
  - Extracted `isSafeWebUrl` into `src/image-url.mjs` and injected `nativeToolRunner: runNativeToolTurn` from Gateway and MCP/CLI into `NativeDirectProvider`, removing 4 gateway-only `native_search`/`native_youtube` modules (~49.5 KB) from `pi-gemini-app` (dropping unpacked size from `511,011` B to `471,805` B), `openclaw-gemini-app`, and `opencode-gemini-app`.
- **Startup Signal Registration Ordering** (`src/gateway-server.mjs`):
  - Registered `SIGINT`, `SIGTERM`, `SIGHUP`, and `SIGBREAK` shutdown handlers before logging `gateway.started` so immediate post-start signals never hit Node's default termination path or leak `runtime.lock`.

## 1.13.2 — 2026-12-08

### Graceful Shutdown & Outbound Proxy Teardown (Fixes #21), Unfinished URL Preview Hold (Fixes #23), Google AI Pro `gemini-carbon` Eligibility (Fixes #22), and OpenClaw Prefix-Cache `tool_call_id` Normalization (`pi-gemini-app@0.1.21`, `openclaw-gemini-app@0.1.17`, `opencode-gemini-app@0.1.13`, `mcp-gemini-app@0.1.12`, `gemini-app-cli@0.1.6`)
- **Graceful Shutdown & Outbound Handle Teardown (Fixes #21)** (`src/gateway-server.mjs`, `src/gateway/app.mjs`, `src/gateway/outbound-proxy.mjs`, `src/gateway/native-transport.mjs`, `src/gateway/subscription-transport.mjs`, `src/gateway/oauth-identity.mjs`, `src/gateway/accounts.mjs`, `test/gateway-startup.test.mjs`, `test/gateway-transport.test.mjs`):
  - Added explicit `process.exit(0)` at the end of clean `SIGTERM`/`SIGINT`/`SIGHUP` shutdown (preserving idempotent drain and `store.unlock()`) and unconditional `process.exit(1)` on startup failures so Docker containers no longer linger as zombie `unhealthy` processes.
  - Cleared `server.close()` fallback timers on clean close, unref'd closing HTTP/2 sockets during the 250 ms graceful flush window, forwarded `shutdownController.signal` into `identifyGoogleAccount()` with early-abort rejection handling in `#raceShutdown()`, and fixed `fetchWithProxy()` to omit `agent: false` so `https.request` traverses the CONNECT tunnel, handles `204`/`205`/`304`/`HEAD` null-body responses without callback exceptions, and destroys sockets/tunnels cleanly on end or mid-body abort.
- **Unfinished Trailing URL Preview Hold (Fixes #23)** (`src/tool-protocol.mjs`, `test/gateway-tool-fences.test.mjs`, `test/pi-extension.test.mjs`):
  - Added a zero-allocation `O(n)` `matchUrlPreviewTrigger()` hold inside the shared `createToolCallSplitter()` (`safePendingPreview()` + `scanInlineText(..., { interrupted: true })`) that conservatively holds unfinished trailing URLs (`http://`, `https://`, `www.`, `[http://`, `[https://`, `[www.`) and URLs inside unclosed backticks until newline, closing backtick, or clean EOF — preventing post-2 KB Gemini App temporary auto-link rewrites from tripping `NON_MONOTONIC_NATIVE_RESPONSE` while preserving strict monotonicity and verbatim EOF output.
- **Google AI Pro `gemini-carbon` Eligibility (Fixes #22)** (`src/gateway/subscription.mjs`, `src/admin-v2/app.js`, `src/gateway/mcp-core.mjs`, `src/openai-contract.mjs`, `extensions/*`, `docs/API_SUPPORT.md`, `docs/ACCOUNT_LIFECYCLE.md`, `README*.md`, tests):
  - Removed `'pro'` from the single-source-of-truth `CARBON_EXCLUDED_TIERS` (`['free', 'plus']`), unlocking `gemini-carbon` routing and model discovery for eligible Google AI Pro accounts across Gateway, Pi, OpenClaw, and OpenCode while keeping Free and Plus excluded and letting upstream attribution/precondition verification fail closed on Pro accounts without Carbon access.
  - Updated trilingual Admin UI exclusion badges (`Requires Pro / Ultra · not routed` / `需 Pro / Ultra 方案 · 不路由`), demo fixtures, and documentation across all packages.
- **Strict Prefix-Cache `tool_call_id` Aliasing for OpenClaw** (`src/gateway/continuation-cache.mjs`, `test/gateway-prefix-cache.test.mjs`):
  - Normalized OpenClaw strict-alphanumeric `call<24hex>` IDs strictly to gateway `call_<24hex>` inside prefix-cache hashing (with same-history alias collision fail-closed protection), restoring Robin continuation cache hits on stock OpenClaw sessions.

## 1.13.1 — 2026-12-07

### Remote OAuth Callback Paste in Admin UI, Zero-Param Command-Line OAuth (`gemini-gateway login`), and Pi / OpenClaw Verified `empty_response` Single Retry (Fixes #19, Fixes #20) (`pi-gemini-app@0.1.20`, `openclaw-gemini-app@0.1.16`, `opencode-gemini-app@0.1.12`, `mcp-gemini-app@0.1.11`, `gemini-app-cli@0.1.5`)
- **Remote Admin UI Manual OAuth Callback Paste (Fixes #19)** (`src/gateway/accounts.mjs`, `src/gateway/app.mjs`, `src/admin-v2/app.js`, `src/admin-v2/styles.css`, `test/gateway-identity.test.mjs`, `test/admin-v2-static.test.mjs`, `test/browser/admin.spec.mjs`):
  - Exposed `POST /admin/api/accounts/login/:flowId/callback` behind existing Host, Origin, session, and CSRF protection (8 KiB cap, zero key/token/code echo, sanitized `account.login.callback` audit event) delegating directly to `native-wire/oauth-loopback.mjs`'s single-source-of-truth `completeCallbackUrl()` (shared PKCE `code_verifier`, `state`, and synchronous `used` mutual-exclusion guard).
  - Normalized all callback errors (`INVALID_CALLBACK_URL`, `INVALID_LOGIN_STATE`, `LOGIN_DECLINED`, `LOGIN_ALREADY_USED`, `OAUTH_FLOW_EXPIRED`, `OAUTH_FLOW_NOT_PENDING`, `OAUTH_LOGIN_FAILED`, `OAUTH_LISTENER_UNAVAILABLE`), preserving pending flows on recoverable typos and keeping `acceptTerms` and targeted reconnect (`OAUTH_ACCOUNT_MISMATCH`) semantics identical to localhost loopback.
  - Added a default-collapsed trilingual manual callback URL paste panel (`#oauth-manual-callback`) inside the Admin UI OAuth waiting dialog supporting full `http://localhost:...` redirect URLs or `?state=...&code=...` query strings, Enter-key submission without triggering outer dialog submit, inline retry on typos/oversized input, and automatic input clear/disable on submit, cancel, or terms phase.
- **Zero-Param Command-Line OAuth (`gemini-gateway login` / `npm run login`) (Fixes #19)** (`src/gateway/cli-login.mjs`, `bin/gemini-gateway`, `package.json`, `scripts/offline-product-tests.mjs`, `test/gateway-cli-login.test.mjs`):
  - Added a zero-argument `gemini-gateway login` (and `npm run login`) command that prints the Google OAuth URL and accepts pasted redirect URLs (or automatic localhost loopback completion) for headless SSH, VPS, and Docker workflows.
  - Automatically operates in offline mode when the gateway is stopped (`createIfMissing: false` -> `store.lock()` -> `store.reload()` with zero unlocked disk writes) or live mode via the Admin API when the gateway is already running (resolving persisted `settings.host`/`port` + env overrides, verifying `ADMIN_LOGIN_REQUIRED` before sending credentials, sanitizing remote error codes with a 64 KiB response cap, filtering CSI escapes in hidden TTY password prompts, deduplicating cancellation `DELETE`, and always logging out cleanly).
- **Pi / OpenClaw Verified `empty_response` Single Automatic Retry (Fixes #20)** (`extensions/pi/stream.js`, `test/pi-extension.test.mjs`, `test/openclaw-extension.test.mjs`):
  - Added `'empty_response'` to `ALLOWED_RECOVERY_KINDS` in `extensions/pi/stream.js` (shared by both `pi-gemini-app` and `openclaw-gemini-app`), enabling 1 bounded automatic retry strictly when zero output has been emitted (`!started`), the request is not aborted, and `isVerifiedEmptyResponse()` confirms an upstream empty turn (`no_text`, `thoughts_only`, `whitespace_only`), matching Gateway and OpenCode behavior.

## 1.13.0 — 2026-12-07

### Opt-In Stateless Prefix-Cache Robin Continuation (`prefixCacheEnabled`) & Opt-In Burst Admission Queue + Reason-8 Downgrade Backoff (Fixes #18) (`pi-gemini-app@0.1.19`, `openclaw-gemini-app@0.1.15`, `opencode-gemini-app@0.1.11`, `mcp-gemini-app@0.1.10`, `gemini-app-cli@0.1.4`)
- **Opt-In Stateless Prefix-Cache Robin Continuation (`prefixCacheEnabled` / `GATEWAY_PREFIX_CACHE`)** (`src/gateway/continuation-cache.mjs`, `src/native-provider.mjs`, `src/gateway/app.mjs`, `src/gateway/pool.mjs`, `src/openai-contract.mjs`, `src/tool-protocol.mjs`, `src/openai-usage.mjs`, `src/gateway/response-delivery.mjs`, `src/admin-v2/app.js`, `test/gateway-prefix-cache.test.mjs`):
  - Added an opt-in, RAM-only single-writer leased conversation cursor store (`ContinuationCache`: max `128` entries / `8` per API key, `25m` idle TTL, `60m` max age, `64` turns/conversation, process-local HMAC key isolation) that accelerates multi-turn text and parallel prompt-tool loops by reusing ephemeral `temporaryChat: true` Robin `1014` continuation handles — cutting multi-turn weekly quota consumption by ~78–85% and wire upload size by >99% with zero Gemini chat history written.
  - Preserved 100% stateless OpenAI client semantics: clients continue sending full history, `usage.prompt_tokens` / `input_tokens` keep full canonical estimates so auto-compaction keeps working, and saved tokens are surfaced via `prompt_tokens_details.cached_tokens` / `input_tokens_details.cached_tokens` plus `X-Gemini-Prefix-Cache: hit | seed | miss | fallback | bypass`.
  - Shared single-source-of-truth `[Tool Protocol Reminder]` and `formatCallerToolResult()` (`tool_call_id` first + `call_index` + `name`), normalized `content: null`/whitespace-only assistant tool turns and canonical JSON argument key order, enforced pre-output `expectedConvId` verification before releasing any text (auto-falling back in-place to Full Replay on expired/mismatched handles without tainting account health), guarded commits strictly on clean `wire_end` completion (excluding `complete_grace`, EOF suppression, tool-recovery prompts, and revoked/disabled owner/account epochs), and bypassed `store: false`, images, structured output, `native_search`, `native_youtube`, and `gemini-auto`.
  - Added a live trilingual **Prefix cache (Robin continuation)** switch (`#setting-prefixCacheEnabled`) with real-time hit/miss/saved-KB/cursor stats in Admin UI Settings, `Prefix hit` badges in the Request explorer, and `GATEWAY_PREFIX_CACHE=1|0` startup env default support.
- **Opt-In Model-Aware Admission Queue & Single-Account Reason-8 Downgrade 429 Backoff (Fixes #18)** (`src/gateway/admission-queue.mjs`, `src/gateway/pool.mjs`, `src/gateway/quota-failover.mjs`, `src/gateway/app.mjs`, `src/gateway/state.mjs`, `src/gateway-server.mjs`, `src/admin-v2/app.js`, `docs/LOCKS_AND_LIMITS.md`, `test/gateway-traffic-shaping.test.mjs`):
  - Added a unified model-aware pre-execution bounded FIFO `AdmissionQueue` coordinating global `maxConcurrent` and per-account (`inFlight < 2`) capacity across `/v1/chat/completions`, `/v1/responses`, and `/mcp` without cross-model head-of-line blocking, with client-disconnect cancellation, `16 MiB` queued-payload cap, `96` active+queued socket headroom, zero-slot `RequestResumption` follower wakeup, `X-Gemini-Queue-Wait-Ms`, and `503 SERVER_SHUTDOWN` (`Retry-After: 2`) on shutdown (keeping `/admin/api/accounts/:id/test` isolated with `409 ACCOUNT_BUSY`).
  - Added opt-in single-account short jittered backoff (`[4000, 9000] ms ±15%`, `0–2` retries) strictly scoped to transient `429 NATIVE_QUOTA_INSUFFICIENT` (`downgradeReason === 8`) when no alternative eligible account is available, with slot-held pure in-memory `(accountId, model)` pacing and deadline headroom guard; hard quota exhaustion (`NATIVE_QUOTA_EXHAUSTED`, reasons `2/3/6`) never retries.
  - Wired all 3 controls (`queueWaitMs`, `queueMaxPending`, `downgradeBackoffRetries`) into live Admin UI Settings (**Traffic shaping & burst queueing**, immediate effect without restart) alongside `GATEWAY_QUEUE_WAIT_MS`, `GATEWAY_QUEUE_MAX_PENDING`, and `GATEWAY_DOWNGRADE_BACKOFF_RETRIES` startup env defaults (all default `0` / fail-fast).

## 1.12.0 — 2026-12-06

### Direct Admin Account Reconnect Flow, Native Wire/Prompt Hot-Path Allocation Optimization, Shared Extension Package Builder, and Reference Model Mapping Docs (#17) (`pi-gemini-app@0.1.18`, `openclaw-gemini-app@0.1.14`, `opencode-gemini-app@0.1.10`, `mcp-gemini-app@0.1.9`, `gemini-app-cli@0.1.3`)
- **Direct Admin Account Reconnect Flow & State/Label Preservation** (`src/admin-v2/app.js`, `src/admin-v2/styles.css`, `src/gateway/accounts.mjs`, `src/gateway/app.mjs`, `test/admin-v2-static.test.mjs`, `test/browser/admin.spec.mjs`, `test/gateway-identity.test.mjs`):
  - Added a direct **Sign in again** CTA on account cards (styled as an amber alert strip matching the terms-acceptance strip) and inside the account drawer so expired or revoked accounts can be re-authenticated in place.
  - Bound reconnect OAuth callbacks directly to the target `accountId`, preserving account labels, routing state, and enabled flags while fixing focus recovery when returning to the drawer.
- **Native Wire & Prompt Hot-Path Allocation Reduction** (`src/gateway/native-transport.mjs`, `native-wire/consumer-tool-codec.mjs`, `src/tool-protocol.mjs`, `src/openai-contract.mjs`, `src/gateway/app.mjs`, `test/gateway-transport.test.mjs`, `test/openai-contract.test.mjs`):
  - Cut per-turn native HTTP/2 wire build allocations and peak memory via single-pass flat 3-frame `buildTurnWire()`, static `FRAME3_WIRE`, pre-alloc `PROMPT_MAX_BYTES` checking, early `wire = null` buffer release after `request.end()` (freeing 8–16 MiB request buffers during generation), and an amortized `O(1)` GC-safe FIFO frame queue cursor.
  - Replaced multi-MB UTF-8 decode round-trips in `native-wire/consumer-tool-codec.mjs` with zero-allocation `isWellFormed()` + leading-BOM validation, reused compiled `serializedTools` via `getCompiledSerializedTools()`, and added `includePrompts: false` to `normalizeResponsesRequest()` so the gateway skips discarded second image/prompt joins.
- **Shared Extension Package Builder & OAuth Expiry Deduplication** (`scripts/lib/package-builder.mjs`, `scripts/build-{pi,openclaw,opencode,mcp,cli}-package.mjs`, `scripts/release-files.mjs`, `extensions/{pi,openclaw,opencode,mcp}/auth.js`, `test/pi-package-build.test.mjs`):
  - Deduplicated all 5 standalone extension package builders onto `scripts/lib/package-builder.mjs` with dual resolved/canonical containment checks (`..cache`-safe `isSameOrDescendant`) and `fs.realpathSync` baselines for `HOME`/`TMPDIR`, and shared `computeExpiresAtMs()` across `extensions/{pi,openclaw,opencode,mcp}/auth.js`.
- **Reference Model Mapping & Downstream Catalog Boundary Docs (#17)** (`docs/API_SUPPORT.md`, `README.md`, `README.zh.md`, `README.zh-CN.md`):
  - Documented canonical short model IDs alongside reference model mapping notes and the boundary between gateway canonical IDs and downstream client model catalogs.

## 1.11.0 — 2026-12-02

### Clean Opt-In Native YouTube Video Analysis (`native_youtube` + `DeleteConversation` Cleanup), `gemini-hydrogen` Native Search (Fixes #14), Extension Precondition Diagnostics (Fixes #15), and Chat `tool_calls[].extra_content` Replay Compatibility (Fixes #16) (`pi-gemini-app@0.1.17`, `openclaw-gemini-app@0.1.13`, `opencode-gemini-app@0.1.9`, `mcp-gemini-app@0.1.8`, `gemini-app-cli@0.1.2`)
- **Clean Opt-In Native YouTube Video Analysis (`native_youtube`)** (`src/gateway/native-conversation-cleanup.mjs`, `src/gateway/native-search-diagnostic.mjs`, `src/native-provider.mjs`, `src/openai-contract.mjs`, `src/gateway/response-delivery.mjs`, `src/gateway/state.mjs`, `src/gateway/app.mjs`, `src/gateway/mcp-core.mjs`, `src/gateway-server.mjs`, `bin/gemini-gateway`, `src/admin-v2/app.js`, `extensions/mcp/`, `extensions/cli/`):
  - Added opt-in native YouTube video analysis (`native_youtube: true` on `/v1/chat/completions` & `/v1/responses`, dynamic `gemini_youtube` on Gateway `POST /mcp`, opt-in `gemini_youtube` on standalone `mcp-gemini-app` via `GEMINI_MCP_NATIVE_YOUTUBE=1` / `--enable-youtube`, and `gemini-app youtube <url> [prompt]` on `gemini-app-cli`) backed by Google's native `youtube_tool` (`gemini-hydrogen` thinking `0/1/2` and `gemini-neon` thinking `2`).
  - Preserved `temporaryChat: true` for 100% of ordinary turns and `native_search: true`. For `native_youtube: true` turns only, buffers the full turn, requires verified `final:youtube_tool` invocation, rejects and withholds any response reporting non-`youtube_tool` native tools or unclassified processing/final tool frames (`502 UNSUPPORTED_NATIVE_TOOL_REPORT`, stripping free-text `upstreamMessage`), verifies per-frame byte-exact `conversationId` consistency, and runs bounded post-turn `RobinService/DeleteConversation` cleanup with unary `GrpcMessageReader` frame verification.
  - Added operator controls and risk disclosures across all deployment surfaces: persisted `nativeYoutubeEnabled` setting (off by default) with trilingual Admin UI toggle, sparse settings draft patching, and explicit amber risk notice (`#native-youtube-risk`); `GATEWAY_NATIVE_YOUTUBE=1|0` default-fallback env var wired into `src/gateway-server.mjs`, `compose.yaml`, and `.env.example`; `bin/gemini-gateway native-youtube [on|off|default|status]` (read-only `status` with `createIfMissing: false`); and lock-inside-reload / post-rename `stateCommitted` hardening across `StateStore`, `src/gateway-server.mjs`, and `bin/gemini-gateway`.
- **`gemini-hydrogen` Native Search Support & Status Preservation (Fixes #14)** (`src/openai-contract.mjs`, `src/gateway/native-search-diagnostic.mjs`, `src/native-provider.mjs`):
  - Enabled `native_search: true` on `gemini-hydrogen` at thinking levels `0`, `1`, and `2` (allowing upstream promotion of `0 -> 1`), unified `NATIVE_SEARCH_THINKING_LEVELS` / `isNativeSearchModeAllowed()`, preserved upstream `429`/`422` error statuses, isolated diagnostic attribution via non-enumerable `INTERNAL_ATTRIBUTION`, and guarded snapshot early-stop against `allowTextSnapshotReplacement`.
- **Sanitized Upstream `grpc-message` Surfacing & OpenCode Precondition Retry Stop (Fixes #15)** (`src/gateway/native-evidence.mjs`, `extensions/opencode/fetch.js`, `extensions/mcp/tools.js`, `src/gateway/terms.mjs`, `extensions/opencode/README.md`):
  - Fixed standalone OpenCode, MCP, and CLI error formatting to read `error.nativeEvidence.upstreamMessage` via shared `extractSafeUpstreamMessage()`, mapped `NATIVE_PRECONDITION_REQUIRED` to HTTP `412` + `X-Should-Retry: false` at the standalone OpenCode adapter boundary to stop pointless retry loops, and forwarded `timeoutMs` in `src/gateway/terms.mjs`.
- **Chat Completions Replayed Gemini `tool_calls[].extra_content` Compatibility (Fixes #16)** (`src/openai-contract.mjs`, `docs/API_SUPPORT.md`, `test/openai-contract.test.mjs`):
  - Validated and stripped replayed assistant `messages[].tool_calls[].extra_content` shaped as `{ google?: { thought_signature?: string | null } | null } | null` using `strippedText()` (enforcing UTF-16 well-formedness and 4 MiB per-value cap) and dedicated `strippedSlots` 16 MiB budgeting in `requestBudget()`, keeping replayed signatures excluded from canonical prompts and estimated `usage.input_tokens`.

## 1.10.0 — 2026-11-30

### Gemini 4 Carbon Support (Fixes #13), Configurable `maxRequestImages` Overflow Gate, Performance & Backpressure Hardening, and Pure Direct Standalone Extensions (`pi-gemini-app@0.1.16`, `openclaw-gemini-app@0.1.12`, `opencode-gemini-app@0.1.8`, `mcp-gemini-app@0.1.7`, `gemini-app-cli@0.1.1`)
- **Gemini 4 Carbon (`gemini-carbon`, Native Mode `8`) Support (Fixes #13, contributed by `@phmrmkv`)** (`src/openai-contract.mjs`, `src/native-provider.mjs`, `src/gateway/subscription.mjs`, `src/gateway/provider-state.mjs`, `src/gateway/quota.mjs`, `src/gateway/app.mjs`, `src/gateway/mcp-core.mjs`, `src/admin-v2/`, `extensions/{pi,openclaw,opencode,mcp,cli}/`):
  - Added `gemini-carbon` (`mode = 8`, advisory `512000` context window, `16384` max tokens, `reasoning: true`) as a fourth native model while keeping `gemini-neon` first in discovery/default routing, preserving `gemini-argon -> gemini-neon` aliasing, and keeping `/ready`, `native_search`, and native diagnostics Neon-only.
  - Enforced strict bidirectional attribution verification (`resolvedModeCategory === 8` and `/\bcarbon\b/i` in response field `30`, failing closed with `MODEL_DOWNGRADE_REJECTED` on cross-model mismatches). Live Google AI Ultra wire evidence (`GetUserStatus` mode `8` and thinking `0/1/2/4` attributions) was contributed by `@phmrmkv`; Pro/Plus/Free isolation, downgrade guards, and all 6 package builds are verified offline.
  - Added shared single-source-of-truth `CARBON_EXCLUDED_TIERS` / `isCarbonExcludedTier()` in `src/gateway/subscription.mjs` so confirmed `free`, `plus`, and `pro` accounts stay out of `gemini-carbon` routing across the Gateway and standalone extensions (`pi`, `openclaw`, `opencode`) while `ultra`, `ultra_neon`, and `unknown` remain eligible, with trilingual Admin UI badges (`Ultra plan only · not routed`).
- **Configurable `maxRequestImages` Gate (Default `24`), HTTP `413` Context-Overflow Contract & `imageCount` Telemetry** (`src/image-input.mjs`, `src/openai-contract.mjs`, `src/gateway/state.mjs`, `src/gateway/request-identity.mjs`, `src/gateway/app.mjs`, `src/admin-v2/app.js`):
  - Added operator-configurable `maxRequestImages` (default `24`, range `0..256`, `0` = `256` protocol ceiling) enforced early in `requestBudget()` before PNG decoding, account reservation, or image upload so screenshot-heavy multi-turn sessions trigger client auto-compaction before hitting upstream multimodal stalls while pure-text 512K sessions stay completely untouched.
  - Upgraded HTTP `413` overflow responses (`IMAGE_COUNT_EXCEEDED`, `IMAGES_TOO_LARGE`, `PROMPT_TOO_LARGE`, `PROMPT_SIZE_LIMIT`, `REQUEST_TOO_LARGE`) with OpenAI-standard `exceeds the context window` / `context_length_exceeded` phrasing and `X-Should-Retry: false` (preserving existing machine `error.code` values) so clients like Pi immediately trigger reactive auto-compaction.
  - Recorded `imageCount` in `describeRequest()` and request diagnostics history and exposed `maxRequestImages` in Admin UI Settings.
- **Performance, Backpressure & Hot-Path Hardening (Batches 1, 2 & 3A)** (`src/image-input.mjs`, `src/openai-contract.mjs`, `src/native-provider.mjs`, `src/gateway/image-download.mjs`, `src/gateway/request-resumption.mjs`, `src/gateway/request-timings.mjs`, `src/gateway/app.mjs`, `extensions/opencode/fetch.js`, `native-wire/robin-current.mjs`):
  - Accelerated image/UTF-8/protocol hot paths with native `zlib.crc32` (with JS fallback), $O(1)$ canonical base64 tail validation, single-pass validated image cache handoff, request-scoped lazy resumption digests, bounded parallel remote image downloads, incremental `visibleText` assembly, single-pass `frameInfo`/codec decoding, and monotonic per-stage request timing telemetry.
  - Hardened OpenCode SSE stream backpressure and keepalive handling, eliminating CI drain races.
- **Pure Direct Native HTTP/2 Standalone `mcp-gemini-app` & `gemini-app-cli`** (`extensions/mcp/`, `extensions/cli/`, `README.md`, `README.zh.md`, `README.zh-CN.md`):
  - Removed the `GEMINI_GATEWAY_URL` OpenAI HTTP wrapper from `mcp-gemini-app` and `gemini-app-cli` so all 5 standalone npm extensions use direct native HTTP/2 Google OAuth exclusively, and updated the trilingual READMEs to clarify direct vs multi-account gateway usage.

## 1.9.0 — 2026-11-27

### Standalone One-Shot & Read-Only Harness CLI (`gemini-app-cli@0.1.0`), `GetUserStatus` Subscription Provenance & Free-Account Routing Safety, Gateway Hardening, and Admin UI Updates (`pi-gemini-app@0.1.15`, `openclaw-gemini-app@0.1.11`, `opencode-gemini-app@0.1.7`, `mcp-gemini-app@0.1.6`, `gemini-app-cli@0.1.0`)
- **New Standalone Package: `gemini-app-cli@0.1.0`** (`extensions/cli/cli.js`, `extensions/cli/readonly-tools.js`, `extensions/cli/README.md`, `extensions/cli/SKILL.md`, `scripts/build-cli-package.mjs`, `scripts/check-cli-package.mjs`):
  - Added a zero-dependency non-interactive Unix CLI (`gemini-app` / `gemini-app-cli`) supporting both direct Google OAuth HTTP/2 and optional `GEMINI_GATEWAY_URL` multi-account gateway routing.
  - Supports `ask` (streaming direct HTTP/2 with `getOutputCommitState` 2 KiB commit boundary & gateway SSE, piped stdin, repeatable `-f`/`--file` strict UTF-8 attachments, repeatable `-i`/`--image` multimodal attachments, `-o`/`--output` atomic writes, `--json`, and `--timeout`), `search` (Google Search grounding with verified citations), `quota`, `models`, `login [--remote] [--accept-terms]`, `status`, and `logout`.
  - Added validated JSON Schema Structured Outputs (`--schema <file|json>`) reusing `normalizeChatResponseFormat` and `validateStructuredOutputText` with bounded single-retry protocol recovery.
  - Added an opt-in sandboxed read-only workspace harness (`--tools readonly` / `read,grep,find,ls` + `--cwd`, `--max-turns`, `--verbose`) with zero `child_process`, zero writes, polynomial-time non-backtracking `**/` glob matching, UTF-16-safe literal `grep` with 16 MiB scan caps, case-folded secret-path denylist, batch `tool_call` ID normalization, and hard 32 KiB / 256 KiB output & overall deadline budgets.
  - Shared `extensions/mcp/auth.js` and `extensions/mcp/tools.js` via clean owner/env parameterization with strict bidirectional credential isolation (`owner: "gemini-app-cli"` vs `"mcp-gemini-app"`), read-only external auth reuse, and `NATIVE_PERMISSION_REJECTED` (403) pre-publish token refresh retry.
  - Updated `README.md`, `README.zh.md`, `README.zh-CN.md`, and the 5-logo `docs/assets/extensions-overview.jpg` banner.
- **`GetUserStatus` + `cap529` Subscription Tier Detection & Free-Account Neon Routing Safety** (`src/gateway/subscription.mjs`, `src/gateway/subscription-transport.mjs`, `src/gateway/pool.mjs`, `src/gateway/state.mjs`, `extensions/pi/`, `extensions/openclaw/`, `extensions/opencode/`, `extensions/mcp/`):
  - Switched live subscription tier lookup to `GetUserStatus` + `cap529` with strict `subscriptionRpc: "GetUserStatus"` provenance across the gateway and all standalone extensions, dropping un-provenanced legacy tier assumptions during outages.
  - Excluded Free accounts from `gemini-neon` routing and invalidated stale pre-Free / downgraded Neon verification snapshots so Free accounts no longer enter Neon failover loops.
  - Hardened 429 quota/throttle handling and Admin UI throttle display.
- **Gateway Terminal Outcomes, Admission Budgets, SSE Usage, Tool Namespaces & O(n) gRPC Framing** (`src/gateway/app.mjs`, `src/gateway/response-delivery.mjs`, `src/native-provider.mjs`, `src/responses-tool-namespaces.mjs`, `src/openai-usage.mjs`):
  - Hardened terminal completion outcomes, admission budgets, SSE usage reporting, Responses tool namespace handling, and linear $O(n)$ gRPC frame assembly.
- **Admin Console UI Enhancements** (`src/admin-v2/index.html`, `src/admin-v2/app.js`, `src/admin-v2/styles.css`):
  - Added a high-contrast GitHub icon topbar link and a dismissible active-workspace GitHub star prompt across all 3 locales (`EN` / `繁體中文` / `简体中文`).

## 1.8.3 — 2026-11-26

### Streaming Tool-Call Revision Rebasing (Fixes #11), Instant Inline-Backtick Streaming Preview (Fixes #10), and Zero-Call Hallucinated Tool-Result Recovery (`pi-gemini-app@0.1.14`, `openclaw-gemini-app@0.1.10`, `opencode-gemini-app@0.1.6`, `mcp-gemini-app@0.1.5`)
- **Deferred Tool-Call Emission & Same-ID Snapshot Revision Rebasing (Fixes #11)** (`src/native-provider.mjs`, `src/gateway/app.mjs`, `extensions/pi/stream.js`, `extensions/opencode/fetch.js`, `test/gateway-response-revisions.test.mjs`, `test/nonmonotonic-commit-boundary-offline.mjs`):
  - Added `deferToolCalls: true` across the HTTP Gateway, Pi/OpenClaw (`extensions/pi/stream.js`), and OpenCode (`extensions/opencode/fetch.js`) so parsed caller tool calls are held until the turn finishes cleanly (`END_STREAM` / `modelComplete`), hits a verified `postToolIdleStall` / `NATIVE_TURN_TIMEOUT`, or salvages already-validated calls before a trailing `TOOL_ERRORS` block. Because clients never execute tool calls before turn completion, deferring adds zero turn latency while preventing draft no-op calls from executing.
  - Added `tryRebaseLive()` for same-`responseId` cumulative snapshot revisions that preserve already-delivered visible text and published calls, replacing retracted draft tool calls cleanly instead of failing with `NON_MONOTONIC_NATIVE_RESPONSE` — while keeping revisions of already-shown text or missing/changed `responseId` strictly fail-closed.
  - Hardened edge transitions: bound `modelComplete` and deferred call release strictly to accepted snapshots (`snapshotAccepted`), salvaged already-validated Call A when a trailing Call B has broken JSON followed by reset/timeout, and deferred temporary mid-revision `TOOL_ERRORS` inside `tryRebaseLive()` when the delivered prefix remains intact so a subsequent same-ID frame can repair it cleanly.
- **Immediate Inline-Backtick Streaming Preview & Incremental $O(n)$ Scanner (Fixes #10)** (`src/tool-protocol.mjs`, `native-wire/test/tool-protocol.test.mjs`):
  - Fixed `safePendingPreview()` holding back trailing lines without `\n` at the first single backtick `` ` `` (which previously froze visible text before inline code for up to 45 seconds during `postOutputToolIdleMs` waits). Ordinary 1–2 backtick inline code now streams immediately while potential `tool_call` fence openings (` ``` `) remain safely held.
  - Replaced repeated per-chunk trailing-line rescans with a localized $O(n)$ incremental cursor inside `safePendingPreview()` (64 KiB single-line stress benchmarks reduced from ~174–230 ms to ~3.5–5.6 ms).
- **Zero-Call Hallucinated `[Caller tool result]` Wire-Block Guard & Automatic Recovery** (`src/tool-protocol.mjs`, `src/native-provider.mjs`, `src/gateway/automatic-recovery.mjs`, `extensions/pi/stream.js`, `extensions/opencode/fetch.js`):
  - Unified `classifyCallerResultWire()` with `leadingWhitespace` buffering and `flush({ interrupted })` so models that echo synthetic `[Caller tool result] {"tool_call_id":...}` blocks with zero prior `tool_call` fences are caught immediately, cancelled upstream, and automatically recovered via targeted `MALFORMED_TOOL_CALL` (`hallucinated_caller_result`) guidance instead of leaking synthetic transcript text and halting agent loops.

## 1.8.2 — 2026-11-25

### Hotfix: Restore `hasText` Guard on `post_complete` Grace Timer (`pi-gemini-app@0.1.13`, `openclaw-gemini-app@0.1.9`, `opencode-gemini-app@0.1.5`, `mcp-gemini-app@0.1.4`)
- **Prevent premature `2s` cancellation of long-thinking `gemini-neon` turns** (`src/native-provider.mjs`):
  - Restored `facts.modelComplete && facts.hasText` in `selectIdleDeadline()` and removed the `v1.8.1` empty-text `post_complete` cutoff. Real Gemini App streams emit intermediate pre-text frames carrying `field 9 = 1` (`completed = true`) with empty display text during deep thinking and pause `> 2s` before streaming the visible reply; arming the 2-second `post_complete` grace timer before any visible text arrived prematurely cancelled healthy turns with `INCOMPLETE_NATIVE_RESPONSE` → `GENERATION_FAILED`.
  - Preserved all `v1.8.1` Issue #8 (Responses replay compatibility) and Issue #9 (`postOutputToolIdleMs`, bounded thought-progress tracking, ordered non-incremental delivery, incremental flush sink error propagation) fixes intact.

## 1.8.1 — 2026-11-25

### Responses Replay Compatibility (Fixes #8), Tool-Aware Long-Context Idle Patience (Fixes #9), and OpenCode V2 Dual Support (`pi-gemini-app@0.1.12`, `openclaw-gemini-app@0.1.8`, `opencode-gemini-app@0.1.4`, `mcp-gemini-app@0.1.3`)
- **Standard OpenAI Responses Mid-Conversation Replay Compatibility (Fixes #8)** (`src/openai-contract.mjs`, `src/responses-tool-namespaces.mjs`, `src/gateway/app.mjs`, `docs/API_SUPPORT.md`):
  - Accepted inert assistant `message.phase` (`"commentary"`, `"final_answer"`, `null`), coalescing interleaved assistant commentary between parallel tool calls so it never trips `PENDING_TOOL_CALLS`.
  - Validated and transparently stripped replayed `type: "reasoning"` items under a dedicated `16 MiB` stripped-reasoning budget without flushing deferred tool images; unified `usage.input_tokens` / `prompt_tokens` estimation from the single-source canonical prompt (`CANONICAL_PROMPT_CHARS` / `CANONICAL_IMAGE_COUNT`) so stripped `encrypted_content` and JSON escapes never inflate token estimates.
  - Accepted completed historical paired `custom_tool_call` / `custom_tool_call_output` items as read-only history replay (wrapped as `{"input":"..."}` with `<= 256 KiB` pre/post-serialization bounds, call-kind/`name`/`namespace`/duplicate-`call_id` linkage enforcement, and namespace alias reservation) while keeping active `tools` with `type: "custom"` fail-closed (`400 UNSUPPORTED_TOOL_TYPE`).
  - Unified OpenAI SDK replay metadata validation (`id`, `status`, `caller`, `async`, `function_call_output.{name, namespace}`), moved `input[].type` dispatch ahead of message key checks (`400 UNSUPPORTED_INPUT_TYPE` for opaque `compaction`, `additional_tools`, and `configuration_update`), and enforced `maxPromptBytes` before `request-resumption` cache lookup.
- **Tool-Aware Post-Output Idle Patience & Bounded Thought-Progress Tracking (Fixes #9)** (`src/native-provider.mjs`, `src/gateway/output-recovery.mjs`, `src/gateway/native-evidence.mjs`):
  - Added `postOutputToolIdleMs` (default `45s` via `Math.max(postOutputIdleMs, 45_000)`, inheriting `postOutputIdleMs: null` cleanly) exclusively for `tool_choice: "auto"` turns awaiting an optional tool call (`!hasParsedCalls && !streamingTool`), preventing premature 15s cancellation of `< 2,048B` pre-tool preambles on 180K–450K long-context turns while keeping `END_STREAM` (`0ms`), `modelComplete` (`2s`), `postToolIdleMs` (`6s`), and non-tool / `tool_choice: "none"` (`15s`) unchanged.
  - Added scoped `lastGenerationProgressAt` tracking on `ModelResponse` field `12` + field `16` `nativeThoughtBytes` with one-shot post-text rebase (duplicate/oscillating frames never extend timers) and a finite `maxPostOutputThoughtHoldMs` cap (`135s` default) anchored on `lastTextProgressAt` so turns never hang to `timeoutMs`.
  - Armed `post_complete` grace for empty/thoughts-only `modelComplete: true` turns missing `END_STREAM` (exiting promptly via `validate` as `INCOMPLETE_NATIVE_RESPONSE` with `wireEnded: false`), unified ordered non-incremental item delivery for `response_format` stalls, and propagated flush sink errors instead of marking undelivered calls as benign stalls.
- **OpenCode V2 (`./server`) + V1 (`.`) Dual Plugin Support** (`extensions/opencode/v2.js`, `extensions/opencode/models.js`, `scripts/build-opencode-package.mjs`, `scripts/check-opencode-package.mjs`):
  - Added zero-dependency OpenCode V2 server plugin entrypoint (`exports["./server"]`) alongside V1 (`exports["."]`) with live OAuth connect/cancel, Free vs Pro tier gating, streaming SSE + tool calling, and real V1/V2 binary verification.

## 1.8.0 — 2026-11-24

### Native Windows (`win32`) Support (Fixes #5), Strict Responses Proxy Compatibility (Fixes #6), Sticky Post-Idle Affinity, and State-Machine Refactor (`pi-gemini-app@0.1.11`, `openclaw-gemini-app@0.1.7`, `mcp-gemini-app@0.1.2`, `opencode-gemini-app@0.1.2`)
- **Native Windows (`win32`) Support & `windows-latest` CI (Fixes #5)** (`src/gateway/state.mjs`, `src/gateway/environment.mjs`, `src/gateway/native-diagnostic.mjs`, `src/gateway-server.mjs`, `scripts/run-current-contract.mjs`, `.github/workflows/ci.yml`, `test/gateway-win32-compat.test.mjs`, `docs/LOCKS_AND_LIMITS.md`):
  - Implemented true OS-kernel single-instance locking on Windows using libuv `UV_FS_O_EXLOCK` (`dwShareMode = 0`) on a persistent `.state.lock` handle with an immediate fail-closed `EBUSY` self-probe (distinguishing `EBUSY` contention `STATE_IN_USE` from `EACCES`/`EPERM` `UNSAFE_STATE_PERMISSIONS`, and rejecting unsupported filesystems with `STATE_LOCK_UNAVAILABLE` rather than degrading to unsafe PID-only locking).
  - Hardened newly created Windows `GATEWAY_DATA_DIR` folders using absolute `%SystemRoot%\System32\whoami.exe` and `icacls.exe` with locale-independent SIDs (`*S-1-5-18`, `*S-1-5-32-544`, and both local `S-1-5-*` and Entra ID `S-1-12-1-*` user SIDs), skipped synthesized POSIX `mode & 0o077` bits on `win32` while retaining symlink/hardlink/type/size checks, added bounded `renameWithWin32Retry` around `StateStore.save()` for transient Defender `EPERM`/`EACCES`/`EBUSY`, listened for `SIGBREAK`, and failed closed on optional `NativeDiagnostic.claim()` on `win32`.
  - Converted `scripts/run-current-contract.mjs` `--import` preloads to `file://` URLs and preserved `SystemRoot`/`WINDIR`/`ComSpec` on `win32`; added `windows-latest` to the `current-contract` matrix plus a dedicated `windows-native` CI job verifying real NTFS locking, cross-process contention, forced-kill instant release, 4-way stdin-barrier races, `.env` loading, and loopback `/health` startup.
- **Qualified Responses `response.completed` Compatibility for Strict Proxies (Fixes #6)** (`src/gateway/response-delivery.mjs`, `docs/COMPLETION_CONTRACT.md`, `docs/API_SUPPORT.md`):
  - Separated `response.error` from `response.incomplete_details` in `createResponseDelivery()` so qualified usable Responses SSE completions (`>= 2,048` bytes, validated tool calls, or verified `postOutputIdleStall`) emit `status: "completed"` with **`response.error: null`**, while preserving `incomplete: true` (event + response), `incomplete_details: { reason: "upstream_interrupted", code }`, and `res.incomplete = true` (preventing resumption cache retention).
  - Kept `response.error` intact on `response.failed`, `response.incomplete`, and non-streaming partial responses. Live-verified on 150K-token `POST /v1/responses` turns hitting real upstream `postOutputIdleStall`.
- **Sticky Session & Image Blob Cache Preservation on Benign Post-Idle Stalls** (`src/native-provider.mjs`, `src/gateway/pool.mjs`, `src/gateway/app.mjs`):
  - Tagged verified `post_tool` idle stalls (`postToolIdleStall`) alongside `postOutputIdleStall` so `AccountPool` no longer poisons `session.lastFailure` or increments account failure counts when upstream delivered verified usable output and merely held the stream open—preventing per-turn account ping-pong and per-account image `blobCache` thrashing in long multi-turn sessions.
  - Restricted `X-Gemini-Recovery-Errors` response headers to actual retry attempts (`providerAttempts > 1`).
- **Architectural State-Machine Refactor & Targeted Strict JSON Recovery** (`src/tool-protocol.mjs`, `src/gateway/native-evidence.mjs`, `src/gateway/automatic-recovery.mjs`, `src/gateway/response-delivery.mjs`, `src/native-provider.mjs`, `src/gateway/pool.mjs`, `extensions/pi/stream.js`, `extensions/opencode/fetch.js`):
  - Added closed, privacy-safe `TOOL_JSON_REASONS` syntax subcodes in strict fail-closed `parseBoundedJson()` (fixing nested `invalid_surrogate` catch masking) with single-cause recovery hints appended at the **prompt tail** and 2 uncommitted `tool_protocol` retries across Gateway, Pi, and OpenCode.
  - Fixed OpenCode `post_tool` stall handling and added committed multi-call tail salvage in `pi-gemini-app@0.1.11` and `opencode-gemini-app@0.1.2`.
  - Converged `response-delivery.mjs` onto monotonic 4-state `wirePhase` (`pending → comments_only → events_started → settled`) + `attemptDisposition()` + `classifyInterruptEnding()`; replaced $O(N^2)$ per-frame `probeIdleState()` in `native-provider.mjs` with $O(1)$ `classifyIdleSnapshot()` + pure `selectIdleDeadline()` + single `readExit`; extracted pure `planRetry()` in `pool.mjs`.
  - Added synthetic 150K-token HTTP/2 adversarial long-context suite (`test/gateway-long-context-adversarial.test.mjs`).

## 1.7.0 — 2026-11-23

### Native Gateway `POST /mcp` (Streamable HTTP), Trilingual Admin UI (`EN` / `繁` / `简`), Standalone MCP & OpenCode Plugins, and Pi 1.5.2 Session Affinity (Fixes #4)
- **Native Gateway Streamable HTTP MCP Endpoint (`POST /mcp`) & stdio Bridge (`bin/gemini-gateway mcp`)** (`src/gateway/app.mjs`, `src/gateway/mcp-core.mjs`, `src/gateway/state.mjs`, `bin/gemini-gateway`, `docs/API_SUPPORT.md`):
  - Added an in-process, API-key-authenticated Streamable HTTP JSON-RPC 2.0 MCP endpoint at `POST /mcp` exposing `ask_gemini` (with inline `data:` image support and server-side LFI blocking of `images[].path`), `gemini_search` (grounded `native_search` + formatted Markdown citations), and `gemini_quota` (sanitized pool-level summary with zero emails, labels, tokens, or account IDs, properly distinguishing `usageRows` snapshots from empty snapshots).
  - Enforced DNS-rebinding `Origin` allowlist (`403 ORIGIN_REJECTED`), `MCP-Protocol-Version` validation (`2025-06-18` / `2025-03-26` / `2024-11-05`), JSON-RPC `-32700`/`-32600` compliance, raw-byte `maxPromptBytes` enforcement before image decoding (`PROMPT_SIZE_LIMIT`), `incomplete` turn error surfacing, and a persisted `mcpEnabled` setting (`403 MCP_DISABLED` when disabled without affecting `/v1/*`).
  - Added `bin/gemini-gateway mcp` stdio bridge with HTTPS enforcement for non-loopback URLs, cwd `.env` isolation, bounded concurrency (`8`), typed JSON-RPC request-ID tracking, and client `notifications/cancelled` translation into HTTP aborts.
- **Trilingual Admin UI (`English` / `繁體中文` / `简体中文`) & MCP Controls** (`src/admin-v2/app.js`, `src/admin-v2/styles.css`, `README.md`, `README.zh.md`, `README.zh-CN.md`):
  - Replaced the two-way language toggle with a compact 3-language switcher (`EN | 繁 | 简`) with full `zh-CN` localization and added a complete Simplified Chinese [`README.zh-CN.md`](README.zh-CN.md).
  - Added MCP Quick Connect (`MCP` preset), Client Setup (`MCP Endpoint` URL + status badge + strict JSON `MCP (HTTP)` with `"type": "http"` and local-path `MCP (stdio)` tabs), API Keys dual `/v1` + `/mcp` endpoint strip, Settings `Enable MCP Streamable HTTP endpoint` toggle, and `/mcp` request telemetry & onboarding recognition.
- **Standalone Zero-Dependency Extensions (`extensions/mcp`, `extensions/opencode`)**:
  - Added `mcp-gemini-app@0.1.0` (zero-dependency Node.js `>=22` stdio MCP server with fail-closed `owner`-tagged credential isolation, serialized `.reclaim` cross-process locking + pre-refresh inode-pinned `O_RDWR` updates, read-only external Pi auth support with rotated refresh-token memory tracking, retry account-epoch pinning, `O_NONBLOCK | O_NOFOLLOW` local image loading, and explicit `--accept-terms` ToS opt-in).
  - Added `opencode-gemini-app@0.1.0` (zero-dependency Bun/Node OpenCode native provider plugin with loopback & remote OAuth flows, explicit `GEMINI_OPENCODE_ACCEPT_TERMS=1` opt-in, per-loader isolated subscription tier resolution before `gemini-auto` selection, post-tier-probe account identity verification, retry account-epoch pinning, deferred `startGate` SSE error handling, and `ReadableStream.cancel()` upstream abort).
- **Pi 1.5.2 Session Affinity (Fixes #4)** (`src/gateway/request-identity.mjs`, `docs/API_SUPPORT.md`):
  - Recognized hyphenated `session-id` in explicit session header resolution (`x-session-id` → `x-session-affinity` → `session-id` → `session_id`) with strict `INVALID_SESSION_ID` validation.
  - Updated Pi `User-Agent` detection to match versioned `pi/<version> (...)` and `pi/<version>` headers (e.g. `pi/1.5.2 (win32; node/v24.13.0; x64)`) for `prompt_cache_key` fallback affinity.
  - Live-verified against a 9-account local gateway pool across `session-id`, `pi/1.5.2` + `prompt_cache_key`, and non-session round-robin controls.

## 1.6.6 — 2026-11-22

### Responses `function_call_output` multimodal arrays with tool-image attribution (Fixes #3)
- **Responses Tool-Result Images** (`src/openai-contract.mjs`, `src/openai-usage.mjs`):
  - Accepted array `output` on `POST /v1/responses` `function_call_output` items containing `input_text` and `input_image` parts (matching OpenAI Responses & `pi-ai`'s `convertToolResultOutput`), strictly rejecting invalid part types (`output_text`, bare `text`, `logprobs`, `annotations`, `parsed`) and non-string/non-array `output` (`INVALID_TEXT`).
  - Preserved exact interleaved text positions and parallel tool-call attribution by inserting `[Tool image N for <call_id>]` markers in each tool result and flushing deferred tool images together as a labeled `user` image turn immediately after each consecutive `function_call_output` group (avoiding `PENDING_TOOL_CALLS` on parallel tool calls).
  - Wired `function_call_output` `input_image` slots into `requestBudget()` (256 MiB image budget, shared `MAX_IMAGES = 256` cap) and `measurePromptImagePayload()` (258 tokens/image), and deduplicated inline base64 image decoding per request in `src/image-input.mjs` + `src/openai-contract.mjs` (4× → 1× decode).
  - Verified live end-to-end against Google Gemini (`gemini-neon`) on both the exact Issue #3 payload and parallel multi-image attribution (`call_a=red, call_b=blue`).
- **Protocol & Model Metadata Consolidation** (`native-wire/robin-current.mjs`, `src/openai-contract.mjs`, `src/gateway/*`, `extensions/*`): Consolidated `NATIVE_VERSION` (`1.135.1.1291`), `GATEWAY_USER_AGENT` (`gemini-app2api/1.0`), and shared `MODEL_SPECS` across Gateway, Pi, and OpenClaw with drift-prevention tests.

## 1.6.5 — 2026-11-22

### Dynamic gateway & Admin UI version reporting (Fixes #2)
- **Dynamic Package Version** (`src/gateway/app.mjs`, `scripts/live-acceptance.mjs`): Replaced hardcoded `"1.5.3"` version strings in `overview()`, `GET /health` (and `/admin/api/diagnostics`), and `scripts/live-acceptance.mjs` with dynamic reads from `package.json` so the Admin UI, health probe, and diagnostics always report the installed release version.
- **Admin UI Version Pill Cleanup** (`src/admin-v2/app.js`): Removed the stale `'1.5.3'` fallback in `versionTag()` (hiding the pill until `/admin/api/overview` loads) and switched demo mode's synthetic version label to `'demo'`.
- **Regression Coverage** (`test/gateway-http.test.mjs`, `test/admin-v2-static.test.mjs`): Added assertions verifying `GET /health`, `GET /admin/api/overview`, and `versionTag()` match `package.json` with zero stale version literals.

## 1.6.4 — 2026-11-21

### Hotfix: OpenClaw OAuth login URL & scoped refresh (`openclaw-gemini-app@0.1.5`), `MAX_MESSAGES` 8,192 & accurate image token usage (`pi-gemini-app@0.1.9`)
- **Critical OpenClaw OAuth Hotfix** (`extensions/openclaw/auth.js`, `openclaw-gemini-app@0.1.5`):
  - Fixed OAuth sign-in displaying `visit: undefined` by reading `session.authorizationUrl` returned by `startLoopbackLogin()` (with explicit non-empty URL guard).
  - Added the required post-login scoped token exchange (`refreshNativeCredential(config, tokens.refreshToken)`) to acquire `assistant`/`gemini` scopes before terms check, quota/subscription detection, and generation.
  - Fixed swapped `(cred.refresh, config)` argument order in `refreshOpenClawOAuth` (`refreshNativeCredential(config, cred.refresh)`), verified by a real-loopback + real-refresh integration test in `test/openclaw-extension.test.mjs`.
- **Long-Session Message Limit** (`src/openai-contract.mjs`): Raised `MAX_MESSAGES` from `1,024` to **`8,192`** (and `requestBudget()` node ceiling from `32,768` to **`131,072`**) and changed overflow responses from misleading `400 MESSAGES_REQUIRED` to standard **`413 REQUEST_TOO_LARGE`** (`param: "messages"` / `"input"`), matching OpenClaw/Pi context-overflow auto-compaction hooks.
- **Accurate Image Token Estimation** (`src/openai-usage.mjs`, `src/gateway/app.mjs`, `src/gateway/response-delivery.mjs`, `extensions/pi/stream.js`): Excluded base64 `image_url` / `input_image` data strings from `promptChars` and billed a fixed **`258` tokens per image** so multi-screenshot sessions no longer inflate `usage.prompt_tokens` by hundreds of thousands of bogus text tokens.

## 1.6.3 — 2026-11-20

### Clean short-reply stall recovery, tighter idle watchdogs & safe deliverable-output gating (`pi-gemini-app@0.1.8`, `openclaw-gemini-app@0.1.4`)
- Fixed short (`< 2,048 B`) verified plain-text replies that stall upstream without `completed: true` / `END_STREAM` (`src/native-provider.mjs`, `src/gateway/app.mjs`, `src/gateway/response-delivery.mjs`, `extensions/pi/stream.js`): once all output validations pass (verified mode/attribution, no unclosed `tool_call` fence, tool choice satisfied, no soft-error/refusal, valid structured JSON), the gateway flushes the reply with `finish_reason: "stop"`, `incomplete: true`, and `data: [DONE]` on attempt 1 (eliminating `shortOutputRetry` and client 300s headers-timeout retry loops), and standalone `pi-gemini-app@0.1.8` / `openclaw-gemini-app@0.1.4` finish cleanly with `done` (`stop` / `toolUse`).
- Tightened upstream idle watchdogs in `src/native-provider.mjs` to **`2s`** (`postCompleteGraceMs`), **`6s`** (`postToolIdleMs`), and **`15s`** (`postOutputIdleMs`), and strictly gated all watchdogs so they **only arm when verified, complete, deliverable output already exists** — preventing premature `504 -> 422 GENERATION_FAILED` aborts during slow mid-`tool_call`, mid-JSON, or prefill pauses.
- Added npm publish helper scripts (`publish:pi`, `publish:openclaw:npm`, `publish:openclaw:clawhub`, `publish:openclaw`, `publish:extensions`) to `package.json`.

## 1.6.2 — 2026-11-20

### Long-context streaming resilience, upstream idle watchdogs & OpenClaw `reasoning_content` compatibility
- Added periodic `15s` SSE `: keepalive\n\n` comments in `src/gateway/response-delivery.mjs` (fanned out live via `SharedResponse.writeKeepalive` in `src/gateway/request-resumption.mjs` without polluting replay buffers) so long prefill/thinking turns do not trip Node.js `undici`'s 300-second `bodyTimeout` (`TypeError: terminated`).
- Removed premature `res.destroy?.()` on `REQUEST_DEADLINE` in `src/gateway/app.mjs`, giving `delivery.interrupt()` a 2-second grace window on healthy sockets to flush `finish_reason: "tool_calls"` / `"stop"`, `incomplete: true`, and `data: [DONE]` cleanly.
- Added immediate upstream cancellation on post-tool `[Caller tool result]` hallucination (`liveSplitter.suppressed` in `src/tool-protocol.mjs` and `src/native-provider.mjs`) so Pi, OpenClaw, and Gateway clients execute emitted tool calls immediately instead of waiting for discarded hallucinated text.
- Added bounded post-complete and post-output upstream idle watchdogs in `src/native-provider.mjs` (shared across Gateway, `pi-gemini-app@0.1.7`, and `openclaw-gemini-app@0.1.3`): `postCompleteGraceMs` (`8s`, cleanly completes verified turns when upstream omits `END_STREAM`), `postToolIdleMs` (`15s`, flushes committed tool calls when upstream stalls), and `postOutputIdleMs` (`45s`, gated on already-committed `>= 2,048 B` output so prefill silence and short `< 2,048 B` replies never trigger false `NATIVE_TURN_TIMEOUT` retry loops).
- Accepted and stripped optional `reasoning_content` and `reasoning` (`string | null`) fields on replayed `assistant` messages in `src/openai-contract.mjs`, fixing `400 UNSUPPORTED_PARAMETER: messages.reasoning_content` errors from OpenClaw and OpenAI-compatible reasoning clients.
- Streamlined `README.md` and `README.zh.md` for faster 30-second onboarding and `v1.6.x` parity.

## 1.6.1 — 2026-11-20

### Multi-image E2E pipeline: lifted artificial 4-image / 2 MiB caps, parallel HTTP/2 uploads & per-account in-memory `blobId` cache
- Lifted the arbitrary `4`-image and `2 MiB` total image caps across the Gateway (`src/image-input.mjs`, `src/openai-contract.mjs`, `src/gateway/image-upload.mjs`, `native-wire/robin-current.mjs`), `pi-gemini-app@0.1.6`, and `openclaw-gemini-app@0.1.2` (`extensions/pi/transcript.js`) to DoS safety bounds of **`256` images**, **`20 MiB` per image**, and **`256 MiB` combined decoded bytes**, after live Robin probes confirmed multi-image (`32+` images) and `10 MiB+` single-image processing. Non-image prompt text/JSON remains strictly bounded at `4 MiB`.
- Raised default HTTP JSON `maxBodyBytes` from `4 MiB` to **`128 MiB`** (max `256 MiB`) in `src/gateway/state.mjs`, with automatic in-memory upgrade of untouched legacy `4 MiB` defaults on restart while preserving any explicit custom `maxBodyBytes` override.
- Upgraded `uploadNativeImages` (`src/gateway/image-upload.mjs`) to multiplex concurrent HTTP/2 uploads (`concurrency = 8`, preserving exact input attachment order) with upload timeouts scaled to the request deadline (up to `180s` per turn / `600s` max).
- Added a lightweight, strictly isolated ephemeral in-memory `ImageBlobCache` (`(accountId, tokenFingerprint, mimeType, sha256) -> blobId`, `15 min` TTL, max `2,048` entries, never storing image bytes or persisting to disk) in `src/native-provider.mjs` and `extensions/pi/stream.js`, eliminating redundant historical screenshot re-uploads across multi-turn E2E sessions while transparently evicting and re-uploading once if an upstream cached `blobId` expires before frames arrive.

## 1.6.0 — 2026-11-20

### Standalone zero-dependency OpenClaw provider plugin (`openclaw-gemini-app`) & retryable `503 SERVER_SHUTDOWN` restarts
- Added a standalone zero-dependency native HTTP/2 provider plugin for **OpenClaw** (`extensions/openclaw/`, published as [`openclaw-gemini-app@0.1.1`](https://www.npmjs.com/package/openclaw-gemini-app)) with manifest-first `openclaw.plugin.json` (`gemini-app` provider, 512k `gemini-neon` / `gemini-hydrogen` and 128k `gemini-flash-lite` / `gemini-auto`, `gemini-argon` alias normalization, Free-tier model filtering), local browser & remote VPS OAuth login with automatic ToS acceptance and `refreshOAuth`, OpenClaw `requestAuth` v1 fresh token resolution with `assertCurrent()`, `/usage` quota snapshot integration + `/gemini-quota` command, failover & context-overflow classifiers, and full parity with the gateway's `15s` HTTP/2 `PING` keepalives, `HTTPS_PROXY` tunneling, and 256-tool support.
- Added a deterministic OpenClaw package builder (`scripts/build-openclaw-package.mjs`), release verifier (`scripts/check-openclaw-package.mjs`, integrated into `npm run test:release`), and offline test suite (`test/openclaw-extension.test.mjs`, `test/openclaw-package-build.test.mjs`), verified with zero breakages/issues by `@openclaw/plugin-inspector` against `openclaw@2026.11.6` and `clawhub package publish --dry-run`; decoupled `src/gateway/oauth-identity.mjs` from `src/gateway/state.mjs` to eliminate `child_process` from the plugin closure.
- Fixed in-flight gateway generation requests interrupted by server shutdown/restart (`src/gateway/app.mjs`) to return a standard retryable **`HTTP 503`** (`code: "SERVER_SHUTDOWN"`, `type: "server_error"`, `Retry-After: 2`) instead of non-retryable `499 invalid_request_error / NATIVE_TURN_ABORTED`, with regression coverage in `test/gateway-http.test.mjs`.
- Added native extension showcase banners (`docs/assets/openclaw-extension.jpg`, `docs/assets/extensions-overview.jpg`) and `openclaw-gemini-app` npm badges across `README.md`, `README.zh.md`, and `extensions/openclaw/README.md`.

## 1.5.3 — 2026-11-20

### Transport resilience (HTTP/2 PING keepalive, `HTTPS_PROXY` support, single-account recovery) & Admin UI v2 visual refresh
- Added periodic `15s` HTTP/2 `PING` keepalives and TCP keepalive to `src/gateway/native-transport.mjs` to prevent 60-second silent-thinking/prefill socket EOF drops (`NATIVE_STREAM_CLOSED_EARLY`).
- Added zero-dependency outbound HTTP(S) `CONNECT` proxy support (`src/gateway/outbound-proxy.mjs`) honoring `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, and `NO_PROXY` across native HTTP/2 RPCs (generation, quota, subscription, terms, image upload), OAuth token/identity fetches, and `pi-gemini-app`.
- Enabled `1` bounded same-account recovery retry (with `250ms` cancellable transport backoff; never retrying `429` quota or `401/403` auth) for single-account pools when `GATEWAY_AUTOMATIC_RECOVERY=1` is active (`src/gateway/pool.mjs`).
- Redesigned Admin UI v2 (`src/admin-v2/styles.css`, `src/admin-v2/index.html`, `src/admin-v2/app.js`) with an obsidian graphite / warm Swiss alabaster theme, high-contrast monochrome primary actions, sapphire & emerald accents, left-aligned account card headers, and refined quota bars & login page while passing all 30 static WCAG AA checks and 70 Playwright browser tests.

## 1.5.2 — 2026-11-19

### Raised tool declaration limits (`256` tools / `512 KiB` / `16,384` nodes), `TOOL_SIZE_LIMIT` `error.param` diagnostics & `pi-gemini-app@0.1.5`
- Raised aggregate caller function-tool declaration limits on Chat Completions (`POST /v1/chat/completions`), Responses (`POST /v1/responses`, including flattened `type: "namespace"` tools), and the shared `pi-gemini-app` runtime from `64` tools / `256 KiB` / `4,096` nodes to **`256` tool declarations**, **`512 KiB`** serialized declaration JSON, and **`16,384`** aggregate JSON nodes, while keeping per-tool parameter schema / single-call argument / structured-output bounds (`256 KiB` / `4,096` nodes), semantic schema depth (`16`), max calls per turn (`32`), and validation work budget (`65,536`) unchanged ([#1](https://github.com/ShawTim/gemini-app2api/issues/1)).
- Added dimension-specific `error.param` reporting (`tools.count`, `tools.bytes`, `tools.nodes`, `tools.depth`) on declaration-side `400 TOOL_SIZE_LIMIT` responses by propagating `error.param` through `compileToolPolicy` (`src/tool-protocol.mjs`), `compilePromptTools` (`src/prompt-tool-schema.mjs`), and `normalizeResponsesTools` (`src/responses-tool-namespaces.mjs`).
- Added `pi.image` catalog banner metadata and README hero preview for `pi-gemini-app@0.1.5` (`extensions/pi/package-meta.json`, `extensions/pi/README.md`, `scripts/build-pi-package.mjs`, `scripts/check-pi-package.mjs`).
- Fixed a flaky macOS `flock(2)` lock-race test in `test/gateway-foundation.test.mjs` where the lock-holding child could exit early before slower racers executed.

## 1.5.1 — 2026-11-19

### Gemini Neon 512k context window, live `neon_pro_policy` quota telemetry & README refresh
- Raised the advertised advisory `context_window` / `contextWindow` for **`gemini-neon`** from `128000` to **`512000`** across `GET /v1/models` (`src/gateway/app.mjs`), `pi-gemini-app@0.1.4` (`extensions/pi/provider.js`), Admin UI v2 (`src/admin-v2/app.js`), and documentation after live needle-in-a-haystack probes confirmed both `gemini-neon` and `gemini-hydrogen` retain start, middle, and tail instructions through `800k` real tokens before upstream silent tail truncation near `~1M`.
- Updated the empirical `GetUsageInfo` quota comparison across `README.md`, `README.zh.md`, `extensions/pi/README.md`, and Admin UI v2 presets from retired Argon-era `~60x` weights to current `neon_pro_policy` measurements (`gemini-neon` is `~1.5x–2x` the quota cost of `gemini-hydrogen` on `thinking=2` coding & multi-tool turns, and `~4x–5x` on `thinking=0` long-text generation, with `gemini-neon` now promoted in default Admin UI presets).
- Added the `pi-gemini-app` Chad Dragon banner image (`docs/assets/pi-extension.jpg`) to `README.md`, `README.zh.md`, and the curated release asset allowlist (`scripts/release-files.mjs`).

## 1.5.0 — 2026-11-19

### Gemini Neon (`gemini-neon`), `gemini-argon` compatibility alias, tool-result hallucination suppression & `pi-gemini-app@0.1.3`
- Added attribution-verified **`gemini-neon`** (`ModeCategory = 3` / `PRO`, strict `/\bneon\b/i` field-30 attribution verification, fail-closed `MODEL_DOWNGRADE_REJECTED`) as the default flagship model across the OpenAI-compatible Gateway, Admin UI v2, Telemetry, `native_search`, and `pi-gemini-app` after Google retired `ModeCategory = 8` (`ULTRA` / Argon) under `neon_pro_policy`.
- Retained **`gemini-argon`** (and `models/gemini-argon`) as a transparent backward-compatibility alias routed to **`gemini-neon`** across `/v1/chat/completions`, `/v1/responses`, Admin account tests, `AccountPool`, recovery handlers, and `pi-gemini-app`, without cluttering `GET /v1/models` or Admin UI with duplicate columns.
- Hardened the caller-owned prompt tool protocol in `src/tool-protocol.mjs` and `src/openai-contract.mjs` (shared by both Gateway and `pi-gemini-app`): added explicit stop/no-echo instructions after ```` ```tool_call ```` blocks and a strictly monotonic post-tool-call suppressor in `createToolCallSplitter` that drops hallucinated `[Caller tool result]` continuations (and trailing fake calls) once at least one valid `tool_call` has been emitted, with zero impact on ordinary zero-call prose or inline code mentions.
- Shipped **`pi-gemini-app@0.1.3`** (following `0.1.2`): includes `gemini-neon` + `gemini-argon` alias, post-tool-call `[Caller tool result]` hallucination suppression, `gemini-auto` (`smartModelSelection`) and Free-tier subscription model filtering, bundled built-in transcript helpers and legacy `Context` / 2-arg `registerProvider` compatibility for older Pi hosts, upstream gRPC `FAILED_PRECONDITION` diagnostics on `NATIVE_PRECONDITION_REQUIRED`, and aligned package README and repository documentation.

## 1.4.0 — 2026-11-18

### Native in-process Pi provider extension, Marketplace package builder, GHCR multi-arch workflow & gateway transport/tool resilience
- Added a zero-dependency native in-process `@earendil-works/pi-coding-agent` (`pi`) provider extension under `extensions/pi/` (`gemini-argon`, `gemini-hydrogen`, and `gemini-flash-lite` directly over HTTP/2 `ProcessQuery` without a separate gateway server), featuring desktop loopback + headless SSH redirect-URL OAuth sign-in (`/login gemini-app` with automatic Google Gemini Terms of Service submission), rolling quota inspection (`/gemini-quota`), bidirectional tool ID/name mapping, lone UTF-16 surrogate sanitization, 2 KiB output hold, single-shot automatic recovery, and `413` context-overflow formatting aligned with Pi's automatic compaction recovery.
- Added a deterministic standalone Pi Marketplace package builder (`scripts/build-pi-package.mjs`), zero-dependency ECMAScript module/security scanner (`scripts/js-module-scanner.mjs`), and 7-gate release verifier (`scripts/check-pi-package.mjs`) producing an isolated 39-file `pi-gemini-app` tarball (`zero` runtime dependencies, `zero` `child_process`/`vm`/`eval`, decoupled OAuth client defaults in `src/gateway/oauth-client-defaults.mjs`, ancestor symlink containment, and isolated V8 ESM loader verification).
- Hardened gateway HTTP/2 and OAuth resilience across `src/gateway/native-transport.mjs`, `src/gateway/accounts.mjs`, and `src/gateway/automatic-recovery.mjs`: guarded unbound `Http2Session.socket` `Proxy` listener cleanup against `ERR_HTTP2_SOCKET_UNBOUND` crashes on peer disconnects, raised the Node.js v22 Happy Eyeballs per-address connect attempt timeout floor (`5,000 ms`) to prevent `ETIMEDOUT` OAuth refresh failures over high-RTT VPN tunnels, and added single-shot transient refresh retry plus pre-commit `502 OAUTH_REFRESH_FAILED` account failover.
- Anchored plain-text `tool_call` fence compliance in `src/tool-protocol.mjs` and `src/openai-contract.mjs` on long/compacted coding-agent contexts by placing `# Available Local Tools` after caller `system` text, adding an explicit guardrail against internal native function-calling channels, and appending a `[Tool Protocol Reminder]` recency anchor when tools are enabled.
- Added automated multi-arch (`linux/amd64`, `linux/arm64`) GitHub Container Registry publishing (`.github/workflows/docker-publish.yml`) on `v*.*.*` release tags (`ghcr.io/shawtim/gemini-app2api:latest`).

## 1.3.5 — 2026-11-17

### Canonical RobinService gRPC paths & upstream 503 failover
- Switched all shipped `RobinService` HTTP/2 gRPC endpoints (`ProcessQuery`, `GetUsageInfo`, `GetTermsOfServiceVersion`, and `AcceptTermsOfService`) across `src/gateway/native-transport.mjs`, `src/gateway/quota-transport.mjs`, `src/gateway/subscription-transport.mjs`, and `src/gateway/terms.mjs` from the unreferenced `httpURLPattern` (`/$rpc/...`) descriptor literal to the canonical `/assistant.mobile.robin.RobinService/...` `:path` constructed by `Gemini.app` (`1.135.1.1291`) `GRPCStreamingTransportImpl` / `GRPC2` transports, restoring live generation across `gemini-argon`, `gemini-hydrogen`, and `gemini-flash-lite`.
- Classified genuine upstream HTTP `503` and empty `grpc-status: 14` (`UNAVAILABLE`) responses as `503 NATIVE_UPSTREAM_UNAVAILABLE` with bounded pre-header account failover and SSE header hold before output starts.

## 1.3.4 — 2026-11-17

### Kernel directory locking, shutdown hardening, OpenAI compatibility & CI chaos gates
- Replaced pathname/PID-only `runtime.lock` reclamation in `src/gateway/state.mjs` with OS kernel `flock(2)` open-file-description directory locking (Linux `/usr/bin/flock` / `/bin/flock` and macOS `/usr/bin/perl`, static `node:child_process` import supporting Node `>=22.0.0`), failing closed (`503 STATE_LOCK_UNAVAILABLE`) when kernel locking is unavailable, guarding live legacy (`<= v1.3.3`) same-host PID-only owners via open-descriptor checks, rejecting unsafe or non-PID lock objects, automatically reclaiming dead `0600` PID `runtime.lock` files left behind by `SIGKILL` or PID-reused container restarts, and enforcing descriptor identity on `unlock()` while holding the directory lock.
- Hardened `src/gateway-server.mjs` signal and cleanup lifecycles by switching `SIGINT` / `SIGTERM` / `SIGHUP` to persistent listeners (`process.on`) and forcing bounded nonzero exits when startup or shutdown cleanup rejects or hits the 7-second watchdog timer.
- Expanded inert OpenAI ecosystem compatibility in `src/openai-contract.mjs`, `src/tool-protocol.mjs`, and `src/gateway/app.mjs` to accept `user`, `metadata` (up to 16 entries, Unicode code-point and UTF-8 byte limits), `stop`, `n: 1`, `service_tier`, `logit_bias`, `verbosity`, `modalities: ["text"]`, `truncation`, `stream_options` (`{ include_usage }`, `{}`, `null`), `store` (`false`, `null`), and `messages[].name` cleanly outside `buildCanonicalPrompt()` and native wire requests, while reporting offending parameter paths in `error.param` (up to 160 characters) without reflecting supplied values.
- Locked regressions into permanent CI chaos, concurrency, and real-SDK gates across `scripts/docker-smoke.mjs`, `scripts/sdk-smoke.mjs`, `test/gateway-foundation.test.mjs`, `test/gateway-startup.test.mjs`, `test/gateway-ignored-options.test.mjs`, `test/openai-contract.test.mjs`, and `test/sdk/smoke.py`.

## 1.3.3 — 2026-11-16

### Docker Compose cross-container networking and authority validation
- Separated route-level HTTP `Host` validation in `src/gateway/app.mjs` so Bearer-authenticated `/v1/*` endpoints accept canonical container, service-DNS (`http://gateway:18989/v1`, `http://<service-name>:18989/v1`), `host.docker.internal`, cluster, private-IP, and reverse-proxy authorities without triggering `403 HOST_REJECTED` or changing `GATEWAY_PUBLIC_ORIGIN`.
- Allowed container and internal network `GET /health` and `GET /ready` probes across single-label service names, `.internal`/`.local`/`.localhost`/`.home.arpa`/`.svc`/`.svc.cluster.local`, loopback/private/CGNAT IPv4, and canonical IPv6 (`::1`, `::ffff:0:0/96` private mappings, `fc00::/7` ULA, `fe80::/10` link-local), plus optional `GATEWAY_ALLOWED_PROBE_HOSTS` forwarded by `compose.yaml`.
- Kept `/admin/*` `Host` and `Origin` allowlists symmetric on `GATEWAY_PUBLIC_ORIGIN`'s effective port (preserving explicit `:80`/`:443` and cross-scheme ports, supporting `127.0.0.1` / `localhost` / `[::1]` aliases on HTTP loopback origins without widening HTTPS origins), and hardened request parsing against duplicate `Host` headers, non-canonical IPv4 literals, malformed percent escapes, `%00`, backslashes, and fragments.

## 1.3.2 — 2026-11-16

### Zero-config OAuth onboarding and upgrade healing
- Added built-in fallback desktop OAuth 2.0 loopback client configuration (`DEFAULT_OAUTH_PROFILE` in `src/gateway/state.mjs`) so fresh clones work out of the box (`npm start` or `docker compose up -d --build`) without a manual `import-profile` step or `409 OAUTH_PROFILE_REQUIRED` rejection on first Google sign-in.
- Automatically healed existing `v1.0.0`–`v1.3.1` state files with `"profile": null` and empty `accounts` in memory on startup without rewriting passive `state.json` bytes, preserving existing client API keys and settings while keeping `import-profile` available for optional overrides before accounts are added.
- Scoped the `GOCSPX-` Installed-App constant check in `scripts/release-files.mjs` while keeping full-repository blocks on user access/refresh tokens (`ya29.`, `1//`), gateway keys (`gsk_`), private keys, and personal paths, and aligned `DISCLAIMER.md`, `README.md`, `README.zh.md`, and `docs/OPERATIONS.md`.

## 1.3.1 — 2026-11-15

### CI and documentation alignment
- Updated the pinned offline product manifest count assertion in `scripts/verify-offline-product-runner.mjs` (`65` -> `66` files) after adding `test/gateway-structured-output.test.mjs`, restoring the `Verify staged product runner isolation` CI gate across Linux and macOS.
- Aligned the offline product manifest count in `CONTRIBUTING.md` (`66-file manifest`).

## 1.3.0 — 2026-11-15

### Structured outputs (`json_schema` and `json_object`)
- Added `response_format` (`text`, `json_object`, `json_schema`) on `POST /v1/chat/completions` and `text.format` (plus bounded `text.verbosity`) on `POST /v1/responses`, compiled and validated through `src/prompt-tool-schema.mjs` with a strict keyword allowlist (`400 UNSUPPORTED_OUTPUT_SCHEMA` on unsupported keywords), safe local `$defs` / `definitions` `$ref` pointer traversal, strict JSON Schema applicability for `not` and `required`, and exact `BigInt`-backed `multipleOf` validation.
- Buffered structured-output turns (including SSE streams) until terminal JSON validation passes, stripped a sole top-level JSON fence cleanly, and wired schema/JSON validation failures into bounded `allowAutomaticRecovery` regeneration before committing output to callers.

### Native search structured `url_citation` annotations
- Mapped verified final-frame `native_search` citations and `webSources` into bounded OpenAI `url_citation` annotations (`<= 64` annotations, `<= 512`-char sanitized titles, UTF-16 code-unit `[start_index, end_index]` spans) across Chat Completions and Responses (JSON and SSE), accepting assistant `url_citation` history on multi-turn replay.
- Enforced canonical URL deduplication, syntactic public-web URL filtering (rejecting IP literals, non-alphabetic TLDs, and reserved/internal host suffixes without performing DNS resolution), and end-to-end deny-wins `forceAccount` exclusion preservation across protobuf decoding and citation mapping.

### Per-account × per-model telemetry and operations console
- Added zero-prompt-logging `ModelTelemetry` counters (`gemini-argon`, `gemini-hydrogen`, `gemini-flash-lite` requests, successes, failures, in-flight turns, output bytes, retries, soft errors, quota errors, and categorized failure counts across `quota`, `auth`, `precondition`, `transient`, `soft_error`, `protocol`, and `other`), preserving `503 NATIVE_CREDENTIAL_REQUIRED` under `auth` and native transport/metadata protocol errors under `protocol`.
- Surfaced pool-wide **Model Traffic & Reliability** on `#overview` and per-account **Per-Model Traffic & Errors** inside the slide-over Account Inspector Drawer, consolidated inline account card expansion exclusively into the inspector drawer, synchronized demo `ready` routing state dynamically across scenarios and account mutations, aligned Models API help copy with incremental 2,048-byte-gated SSE and estimated usage, and refreshed Light/Dark/Mobile-`zh-HK` demo screenshots.

### Local controller hardening and documentation
- Hardened `scripts/internal-server.mjs` private state I/O with `O_NOFOLLOW | O_NONBLOCK` file-descriptor verification, atomic `nlink` replacement retries, strict malformed `service-intent` fail-closed guards, and parenthetical `ps` re-probes for exiting child processes under concurrent controller/supervisor load.
- Aligned `README.md`, `README.zh.md`, `docs/API_SUPPORT.md`, `docs/ACCOUNT_LIFECYCLE.md`, `docs/OPERATIONS.md`, `docs/CURRENT_CONTRACT_TESTS.md`, and `docs/TEST_EXECUTION_SAFETY.md` with the 66-file offline product suite and `1.3.0` contracts.

## 1.2.0 — 2026-11-14

### Operations console & accessibility
- Redesigned the Admin Operations Console (`/admin`) with a Mission Control layout across Overview, Accounts, Activity, Playground, API Keys, and Settings, supporting Dark and Light themes plus English and Traditional Chinese (`zh-HK`).
- Refined inspector drawer navigation, status filter chips, bulk quota synchronization, focus preservation/restoration across drawer close and account card reordering, and WCAG AA primary button / secondary text contrast.
- Updated `README.md` and `README.zh.md` with current console workflows, key vault security notes, and refreshed Light/Dark/Mobile-zh-HK demo screenshots.

### Copyable API key vault & session lifecycle
- Added revealable and copyable client API keys for newly created and migrated keys while keeping legacy non-copyable keys behind one-time hash indicators.
- Guarded asynchronous key reveal and clipboard flows against logout and route round-trips (clearing `revealedKeys` on `#keys` exit or session expiration) so delayed responses never leak or populate stale cache entries.

### Gateway & testing
- Treated exact upstream generic failure reply `I encountered an error doing what you asked. Could you try again?` as a bounded recoverable soft error without fuzzy matching or replay after streamed output has been delivered.
- Expanded static, HTTP, and Playwright browser test coverage across the redesigned admin console, key vault session guards, and soft-error recovery.

## 1.1.1 — 2026-11-13

### Fixes and model metadata

- Fixed false `502 MODEL_DOWNGRADE_REJECTED` aborts on `gemini-hydrogen` when upstream
  Robin emits interleaved unresolved thinking-progress frames (`resolvedModeCategory`
  omitted or `0`, empty/absent text, `completed: false`) carrying placeholder `Used
  Legacy model` field-30 attribution before, during, or after resolved `Used 4
  Hydrogen High model` frames. Attribution and resolved-mode tracking now ignore
  unresolved placeholder heartbeats without text or completion across all models so
  mid-turn or trailing heartbeats never clobber resolved mode state or record
  placeholder attribution, while still failing closed on any resolved, text-bearing,
  or completed non-Hydrogen frame or mode `0` withdrawal.
- Published advisory `context_window: 512000` metadata for `gemini-hydrogen` in
  `GET /v1/models` (`gemini-argon` remains `128000`, and `gemini-flash-lite` omits
  `context_window`).

## 1.1.0 — 2026-11-13

### Breaking changes

- Replaced `gemini-flash` (`400 UNSUPPORTED_MODEL`) with `gemini-hydrogen` (Gemini 4
  Hydrogen on `FAST` mode `1`), enforcing upstream Hydrogen model attribution in
  `ClientGenerateResponse` field `30` and failing closed (`502 MODEL_DOWNGRADE_REJECTED`)
  when legacy Flash or unattributed responses are served.
- Preserved historical `'gemini-flash'` scope acceptance in `state.json` read sanitizers
  (`safeQuota` and `safeAccountError`) so existing `1.0.0` state directories upgrade
  cleanly without dropping stored account metadata.

### Gateway and streaming hardening

- Held incremental SSE deltas until upstream mode, attribution and refusal checks clear
  before calling `publish()`, preventing unverified, refused or downgraded output from
  leaking to streaming callers or triggering short-output retries.
- Enforced bounded SSE write backpressure (`drain` handling with write timeouts) and
  stalled-socket `res.destroy()` cleanup on request deadlines so slow or hung consumers
  cannot retain buffers or stall request lifecycles indefinitely.
- Committed `publishedContent` and `publishedCalls` strictly after `onDelta` resolves,
  skipping trailing splitter flushes on sink failures so partial-output state matches
  what the sink actually accepted.
- Restricted admin login rate-limit increments to failed password checks, tolerated
  stale duplicate `gateway_admin=` cookies ahead of a valid session cookie, and redacted
  `gsk_` client API keys in upstream diagnostic evidence.
- Drained active request controllers, quota refresh jobs, background OAuth/account
  tasks and single-flight waiters during graceful shutdown before closing and unlocking
  `StateStore` (`runtime.lock`), rejecting late writes cleanly with `STATE_CLOSED`.
- Updated `AccountPool` session affinity to true LRU eviction by refreshing map recency
  on hit, and stopped allocating sticky session entries for stateless requests without
  `X-Session-ID`.

### Operations console

- Scoped `401` admin session-expiry clears strictly to `ADMIN_LOGIN_REQUIRED` responses
  so upstream or account-level `401` errors do not sign operators out of the console.
- Wired active cooldown counts into the overview summary, added an explicit issue-filter
  banner and clear action on the accounts view, included `auth_error` accounts under the
  sign-in filter, completed `zh-HK` failover reason translations, and raised dark-theme
  primary button contrast above WCAG AA (`4.5:1`).

### Packaging, security and documentation

- Enforced `git ls-files` tracked-subset verification across `release-files.mjs`,
  `check-release.mjs` and `export-release.mjs` so untracked workspace files can never
  enter release manifests or source exports.
- Hardened `Dockerfile` to loopback-safe defaults (`GATEWAY_HOST=127.0.0.1`,
  `GATEWAY_CALLBACK_HOST=127.0.0.1`, `GATEWAY_ALLOW_REMOTE` unset, `COPY --chmod=a+rX`,
  and `PORT`-aware `HEALTHCHECK`), scoping container `0.0.0.0` / `GATEWAY_ALLOW_REMOTE=1`
  binding explicitly to `compose.yaml`.
- Removed unused fixture helpers from `scripts/offline-client-fixture.mjs` and added
  explicit `incomplete` / `finish_reason` status checks in `examples/client.mjs` and
  `examples/client.py`.
- Added empirical `gemini-argon` vs `gemini-hydrogen` (`~60x`) quota consumption
  warnings and workload tables in `README.md` and `README.zh.md`, and clarified the
  issue-only bug report policy in `CONTRIBUTING.md`.

## 1.0.0 — 2026-11-12

First public release: a self-hosted Node.js gateway that connects your own Gemini
App accounts to OpenAI-compatible clients over the native Gemini App HTTP/2
transport.

### API surface

- `GET /v1/models`, `POST /v1/chat/completions` and `POST /v1/responses`.
- JSON responses and incremental SSE for ordinary text; native search is buffered.
- Static image input (PNG/JPEG/WebP), including base64 data URLs; remote image
  fetching is opt-in.

### Caller-owned tools

- Clients declare functions; the gateway validates calls and returns them as tool
  calls. Execution always stays with the client.
- Tool results are linked back to their original call IDs on the next turn.
- Responses supports function-only namespaces.

### Models, thinking and search

- Model aliases `gemini-argon`, `gemini-flash` and `gemini-flash-lite`.
- `gemini-argon` advertises `context_window: 128000` as an advisory client budget.
  It is not a measured upstream limit, and history is never compacted automatically.
- Synchronous thinking levels `0`, `1`, `2` and `4`, default `2`. Asynchronous Deep
  Think is unsupported.
- Google Search through explicit `native_search: true` for Argon at thinking 2:
  text-only, and without caller tools in the same request.

### Multi-account operation

- Account pool with per-model controls, manual failover, general transient failover
  and a separate quota-only failover policy.
- Sign-in and reconnect, model tests, usage refresh and subscription lookup from the
  management console, in English and 繁體中文.
- Separate client API keys, independent of the admin password and of Google tokens.

### Delivery and failure semantics

- Usable partial output is preserved and closed with explicit incomplete/error
  metadata instead of a fabricated completion.
- A zero-output failure ends as an explicit non-retryable `GENERATION_FAILED` rather
  than an empty success.
- Identical-request HTTP resumption within the original deadline; a client disconnect
  does not silently cancel or restart the work.
- No silent history truncation and no automatic model switching.

### Packaging

- Node.js 22+ with no third-party runtime npm dependencies.
- Dockerfile and Compose deployment with persistent state and loopback publishing.
- Offline product suite, browser suite, SDK smoke and Docker smoke run in CI on Ubuntu
  and macOS.

### Known limitations

- Usage figures are labelled token estimates, not Google's accounting or billing
  numbers.
- Tool calling uses a validated prompt protocol, not native constrained function
  calling.
- Token-cap and format hints do not enforce output-token ceilings or structured JSON
  generation.
- Image generation and editing, audio, embeddings, Realtime and batches are outside
  the supported API.
- Upstream protocol or policy changes can affect availability.

## Earlier development

This repository is published as a single 1.0.0 baseline, so commit-level development
notes are not repeated here. See [DISCLAIMER.md](DISCLAIMER.md) for eligibility and
risk terms.