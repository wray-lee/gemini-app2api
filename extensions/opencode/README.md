<p align="center">
  <img src="https://raw.githubusercontent.com/ShawTim/gemini-app2api/main/extensions/antigravity/assets/logo.png" alt="opencode-gemini-app" width="112" />
</p>

# opencode-gemini-app

[![npm](https://img.shields.io/npm/v/opencode-gemini-app?logo=npm&label=opencode-gemini-app)](https://www.npmjs.com/package/opencode-gemini-app)
[![GitHub Stars](https://img.shields.io/github/stars/ShawTim/gemini-app2api?style=social)](https://github.com/ShawTim/gemini-app2api)

> Part of **[gemini-app2api](https://github.com/ShawTim/gemini-app2api)** — also includes Antigravity, Pi, OpenClaw, MCP, CLI, and a multi-account OpenAI-compatible Gateway. Star & see the [main repository](https://github.com/ShawTim/gemini-app2api).

Zero-dependency native Google Gemini HTTP/2 provider plugin for **OpenCode V2/V1** (`opencode`) and **Magpie** (`usemagpie.ai`). Connect your Google Gemini subscription (**AI Pro**, **AI Ultra**, **AI Plus**, or **Free**) directly via OAuth—no external gateway daemon, no separate Admin Panel, no Docker, and zero external npm dependencies.

## Update notices

With `GEMINI_APP_CHECK_UPDATES=1`, OpenCode V1 can show a toast if npm has a newer version. Checks run only on plugin initialization with a supported TUI, at most once per process per day. V2 does not assume a toast API. No package is installed or changed.

## Install

### Magpie (`usemagpie.ai` — No separate Gateway or Admin Panel)

Install directly inside Magpie so Magpie's native UI manages accounts, quotas, failover, and routing across Claude Code, Codex, and OpenCode:

```sh
magpie plugin add opencode-gemini-app
magpie plugin login gemini-app
```

Or open the Magpie install preview link: <https://usemagpie.ai/p/opencode-gemini-app> and sign in via Magpie's built-in **Plugins** UI.

### OpenCode V2 (`>=2.0.0`, recommended)

Install via the CLI:

```sh
opencode plugin add opencode-gemini-app
```

Or add `opencode-gemini-app` to `plugins` in your `opencode.json(c)` (project or `~/.config/opencode/opencode.jsonc`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-gemini-app"]
}
```

### OpenCode V1 (`1.x`)

Add `opencode-gemini-app` to `plugin` in your `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-gemini-app"]
}
```

The package exposes a dual-compatible `./server` entrypoint (supporting OpenCode V2, OpenCode 1.x, and Magpie) alongside `.`, registering the `gemini-app` provider and its models (`gemini-neon`, `gemini-carbon`, `gemini-helium`, `gemini-auto`) with no manual provider block required.

## Sign In & Select a Model

### Magpie
1. Run `magpie plugin login gemini-app` in your terminal, or open Magpie's **Plugins → Gemini App (Direct HTTP/2)** panel and click **Sign in** (you can add multiple Google accounts directly inside Magpie; each account's model eligibility and quota card are isolated automatically).
2. Select `gemini-neon`, `gemini-carbon`, `gemini-helium`, or `gemini-auto` from Magpie's model picker or routing rules.

### OpenCode (V2 & V1)
1. Open OpenCode and run:
   ```text
   /connect
   ```
2. Select **`Gemini App (Direct HTTP/2)`** (`gemini-app`) and sign in with Google:
   - **OpenCode V2**: single OAuth method supporting both automatic browser localhost callback and remote redirect-URL paste.
   - **OpenCode V1**: choose either **Browser — automatic localhost callback** or **Remote / Headless — paste redirect URL**.
3. Switch models with `/models` and choose:

| Model ID | Context Window | Advisory `limit.output` | Notes |
|---|---:|---:|---|
| `gemini-app/gemini-neon` | `256,000` | `16,384` | High-capability Gemini 4 Neon (`PRO`, Google AI Pro / Ultra; hidden on Free and Plus; thinking + tools + images) |
| `gemini-app/gemini-carbon` | `256,000` | `16,384` | Gemini 4 Carbon (eligible Google AI Pro / Ultra accounts; hidden on Free and Plus) |
| `gemini-app/gemini-helium` | `256,000` | `16,384` | Fast Gemini 4 Helium (`FAST`, ~2× faster and lower quota usage) |
| `gemini-app/gemini-auto` | `128,000` | `8,192` | Dynamic routing (default for Free-tier Google accounts; legacy `gemini-helium-low` and `gemini-flash-lite` alias here) |

## Privacy & Gemini History

**Where your chats go:** explicit models (`gemini-app/gemini-neon`, `gemini-app/gemini-carbon`, `gemini-app/gemini-helium`) require **Gemini History ON** and run as ordinary Google Gemini chats, so prompts, source code, file contents, and tool results may be saved in the selected Google account's **Gemini History**. Only `gemini-app/gemini-auto` requests use temporary chat, and temporary chat is not a guarantee of zero retention.

- **Use a dedicated Google account** for coding agents.
- **Keep Gemini History ON for explicit models:** turning Gemini History off at <https://myactivity.google.com/product/gemini> causes Google to force Auto model selection, so explicit models fail until History is turned back on.
- **Where the notice appears:** the full notice is appended to the `/connect` OAuth instructions (OpenCode V1 and V2). In OpenCode V1, an already-connected account also sees it once per plugin instance on first use via the host's toast UI (`client.tui.showToast`) when that host hook is available; there is no stdout/stderr fallback, so generation and stream output stay untouched. OpenCode V2 has no verified host toast/log channel here, so after upgrading, the notice is shown on the next `/connect` auth view; run `/connect` (or cancel it) to read it.
- **No History management from this plugin:** the plugin never changes your Google account or History settings and never exposes a History tool the model can call. Manage History yourself at Google Activity.

## Features

- **Dual OpenCode V2 + V1 & Magpie Host Support**: Ships native V2 (`./server` via `ctx.integration` / `ctx.provider` / `ctx.model` + authenticated in-process loopback bridge) and native V1 (`.` via `auth.loader` custom `fetch`) from one package, exposing `provider.api` / `baseURL`, reasoning effort `variants` (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, honoring `x-magpie-effort` including `off` and `max` across V1 and V2), `auth.usage()` quota cards (`GetUsageInfo`), `magpie` package metadata (`maxConcurrency: 2`), and an inlined provider icon.
- **Direct Native HTTP/2**: Speaks Google Gemini's native HTTP/2 protocol directly with full live SSE streaming (`15s` keepalives + upstream stall watchdogs). Request and V2 bridge timeout defaults to `300,000 ms` (5 min) and can be tuned within `10,000–600,000 ms` via `GEMINI_OPENCODE_TIMEOUT_MS` (V1 and V2), host V1 plugin options `{ timeoutMs }`, or `provider["gemini-app"].options.timeoutMs` (`provider.options` > plugin options > env; invalid or out-of-range values fall back to lower precedence / `300,000 ms`).
- **Advisory Output-Token Hint & Opt-In Catalog Override (`limit.output`)**: No native output-token budget control is supported in the currently implemented consumer Gemini App HTTP/2 (`ProcessQuery`) wire contract; the default advertised `limit.output` values (`16,384` for Neon/Carbon/Helium, `8,192` for Auto) are conservative advisory client hints rather than measured upstream truncation limits, and replies are never locally clipped. Requests supplying `max_tokens` or `max_completion_tokens` return `X-Gemini-Token-Limit: not-enforced` and `X-Gemini-Ignored-Parameters` on both JSON and SSE responses (matching the Gateway). Clients such as Magpie or Pi that reserve output space from catalog metadata can override the advertised `limit.output` (`1–131072`) via `GEMINI_OPENCODE_OUTPUT_LIMIT=<tokens>` (all models; V1 and V2) or `GEMINI_OPENCODE_MODEL_OUTPUT_LIMITS='{"gemini-neon":65536,"gemini-carbon":65536}'` (JSON or `gemini-neon=65536,...` CSV; V1 and V2), and in OpenCode V1 additionally via host plugin options `{ outputLimit, modelOutputLimits }` or `opencode.json(c)` `provider["gemini-app"].options.{outputLimit,modelOutputLimits}` / `provider["gemini-app"].models["<id>"].limit.output` (`models.<id>.limit.output` > `provider.options` > V1 plugin options > env > default).
- **Zero Runtime Dependencies**: Pure ESM compatible with both Bun (OpenCode runtime) and Node.js `>=22`.
- **Full Tool Calling & Multimodal Attachments**: Up to 256 caller tools, strict schema validation, hallucinated tool-result suppression, and 5-modality user attachments—images (`image_url`), audio (`input_audio` with base64 data and format), short videos (`video_url`), and PDFs (`file.file_data`), plus inline `audio_url` and inline audio/video/PDF wrapped in `image_url` or `file.file_data`—with parallel HTTP/2 uploads and per-session in-memory Blob-ID caching. Estimated image tokens count images only.
- **Built-in Proxy Support**: Honors standard `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, and `NO_PROXY` environment variables.
- **Opt-in Thought Streaming (`reasoning_content`)**: Disabled by default so pre-output retries (`thoughts_only`, `tool_protocol`, transient drops) remain intact. Set `GEMINI_OPENCODE_STREAM_THOUGHTS=1` (V1, V2, and Magpie), host V1 plugin options `{ streamThoughts: true }`, or `provider["gemini-app"].options.streamThoughts: true` in `opencode.json(c)` (V1 / Magpie; `provider.options` overrides plugin options and env) to stream verified native field `12.1` thoughts as `delta.reasoning_content` (SSE) and `message.reasoning_content` (JSON). Once thoughts stream on a turn, HTTP `200` is committed and post-thought automatic retries are disabled.
- **Configurable SSE Pre-Commit Prefix Buffer**: Defaults to `2048` bytes (`2 KiB`) so normal replies stream promptly while short preambles before a malformed tool call still retry silently before HTTP `200` commits. Set `GEMINI_OPENCODE_SSE_PREFIX_BUFFER_BYTES` (`0–65536`, V1 and V2), V1 plugin options `{ ssePrefixBufferBytes }`, or `provider["gemini-app"].options.ssePrefixBufferBytes` (`provider.options` > plugin options > env > `2048`) to hold more prose before committing (note: when `streamThoughts` is enabled, the first thought delta commits SSE immediately regardless of this buffer).
- **Prefix Caching (On by Default)**: Enabled by default; opt out via `GEMINI_OPENCODE_PREFIX_CACHE=0` (V1 and V2), host V1 plugin options `{ prefixCache: false }`, or `provider["gemini-app"].options.prefixCache: false` in `opencode.json(c)` (V1; `provider.options` overrides plugin options and env). Reuses in-memory Robin continuation handles for exact-matching multi-turn text and tool-loop prefixes so sessions send only the new delta and avoid creating a new Gemini history chat on every turn (prompt-payload savings only; no guaranteed proportional drop in weekly quota; the cache stores no retrievable responses, but explicit `gemini-neon`/`gemini-carbon`/`gemini-helium` turns are persisted in the Google account's Gemini history — `gemini-auto` requests use `temporaryChat: true` with `1014` continuation). Enabling it overrides `store: false` for continuation cursors only (`store: true` still returns HTTP 400). Cursors live only in RAM, are scoped to the active OAuth account within each plugin instance or loader, and stay reusable for up to 60 minutes idle or 3 hours total by default — both can be tuned via `GEMINI_PREFIX_CACHE_IDLE_TTL_MINUTES` (`1–1440`, default `60`) and `GEMINI_PREFIX_CACHE_MAX_AGE_MINUTES` (`1–1440`, default `180`; must be `>= idle`, validated fail-fast at initialization across V1 and V2). Longer lifetimes delay automatic conversation cleanup, and Google upstream may still reject an older handle (falling back transparently to full replay before output). Turns whose new delta contains media (which still seed for follow-up text/tool deltas) and structured output bypass safely; observable account switches or logouts evict old handles immediately, and host-dropped loaders age out via bounded in-memory LRU/TTL limits.
- **Quota-Saving Controls (Opt-In)**:
  - **Default Reasoning Effort**: Set `GEMINI_DEFAULT_REASONING_EFFORT=none|minimal|low|medium|high|xhigh` (or `provider["gemini-app"].options.defaultReasoningEffort` / V1 plugin options `{ defaultReasoningEffort }`) to lower the fallback thinking level when a request omits `reasoning_effort` / `thinking_level` (defaults to `high` / level `2` when unset; never opts into asynchronous Deep Think).
  - **Recovery Retry Cap**: Set `GEMINI_MAX_RECOVERY_RETRIES=0|1|2` (or `provider["gemini-app"].options.maxRecoveryRetries` / V1 plugin options `{ maxRecoveryRetries }`) to cap bounded non-transport automatic retries (`tool_protocol`, `structured_output`, `empty_response`, `provider_soft_error`, `incomplete_response`) without disabling transport retries or OAuth token refresh.
- **Automatic Conversation Cleanup (On by Default)**: Retired/evicted prefix-cache conversations and non-cached/failed/aborted turns are automatically deleted upstream in the background (enabled by default; set `GEMINI_AUTO_DELETE_CONVERSATIONS=0` to disable — note that disabling auto-delete preserves Gemini history after retirement only and does **not** extend the in-memory cursor lifetime). No LLM-callable clear-all tool is ever exposed; to permanently delete all existing Gemini conversations on your signed-in account manually, run `npx -y gemini-app-cli conversations clear-all`.

## HTTP Signaling & Stream Semantics (For Gateway / SDK Integrators)

Fronting gateways and OpenAI-compatible SDKs can rely on standard HTTP headers and terminal SSE frames without any custom plugin callbacks:

| Signal | Where | Semantics |
|---|---|---|
| `X-Gemini-Provider-Attempts` | JSON `200`, JSON `4xx`/`5xx`, pre-commit SSE headers | Counts physical `provider.runTurn` dispatches within one fetch (including the initial attempt, internal retries, auth refresh, and continuation fallback; preserved on `504` `REQUEST_DEADLINE` after dispatch and omitted if failure occurs before any dispatch). On SSE, reflects the attempt count at the moment HTTP `200` headers are committed. |
| `X-Gemini-Prefix-Cache` & `X-Gemini-Prefix-Cache-Reason` | JSON `200` & SSE `200` headers | Reports `1014` continuation status (`hit`, `miss`, `seed`, `bypass`, `fallback`) when prefix caching is active, plus the sanitized bypass reason (e.g. `media`, `response_format`, `trailing_assistant`, `native_search`) when status is `bypass`. |
| `X-Should-Retry: false` | JSON `4xx`/`5xx` & pre-commit SSE error responses | Suppresses same-candidate replay on deterministic client/model errors (`400`/`412`/`413`/`422`, `MODEL_DOWNGRADE_REJECTED`), exhausted bounded non-transport recovery (`tool_protocol`, `structured_output`, `empty_response`, `provider_soft_error`, `incomplete_response`), and hard quota (`429` `NATIVE_QUOTA_EXHAUSTED`). Transient `503` transport failures, `NATIVE_QUOTA_INSUFFICIENT`, and `NATIVE_RATE_LIMITED` remain retryable. |
| `error.native_tool_report_reason` | `422` JSON & post-commit SSE `UNSUPPORTED_NATIVE_TOOL_REPORT` errors | Sanitized reason (`unexpected_tool`, `unverified_report`, `report_limit`, `invalid_report`) matching Gateway `errorPayload`; omitted when unrecognized/absent or on `UNSUPPORTED_NATIVE_TOOL_EVENT`. |
| `error.quota_reason` & `Retry-After` | `429` JSON error responses | `error.quota_reason` classifies upstream downgrade causes (`GXU_QUOTA_EXHAUSTED`, `FAST_FLASH_QUOTA_EXHAUSTED`, `QUOTA_EXHAUSTED`, `GXU_BUDGET_LOW`). `Retry-After` (integer seconds) is emitted on `NATIVE_QUOTA_EXHAUSTED` **only** when a confirmed exhausted reset timestamp is known (passive `quotaObservation` or pinned runtime RAM cache `>= 100%` GXU windows, zero extra RPCs) and omitted otherwise. |
| Post-commit SSE `error` (`incomplete: true`) | Mid-stream SSE after HTTP `200` | Once HTTP `200` SSE headers are committed (e.g. after `> 2,048` bytes of prose or `streamThoughts: true`), HTTP `200` alone does not guarantee turn completion. Check terminal stream `error` frames (with `incomplete: true`); failed tool-validation batches never publish unpublished staged tool calls (`salvageToolErrors: false`). |

## Troubleshooting & Terms of Service (`NATIVE_PRECONDITION_REQUIRED`)

- **Native Gemini Terms of Service**: Even if the web app (`https://gemini.google.com/`) works in your browser, Google's native Robin endpoint can require accepting the native main-service terms separately. Running `/connect` accepts native Gemini Terms of Service automatically on completion (disclosed in the `/connect` label and instructions, matching `pi-gemini-app` and `openclaw-gemini-app`). If you prefer sign-in only without accepting terms, start OpenCode with `GEMINI_OPENCODE_ACCEPT_TERMS=0` before running `/connect`:
  ```sh
  GEMINI_OPENCODE_ACCEPT_TERMS=0 opencode
  ```
  If an already-connected account still hits a terms error, run `/connect` again (or accept terms once in the official Gemini mobile app).
- **Mode / tier checks**: If an explicit model (`gemini-neon`, `gemini-carbon`, `gemini-helium`) fails with `NATIVE_PRECONDITION_REQUIRED`, try `gemini-app/gemini-auto` to distinguish an explicit-mode/subscription restriction from an account-wide precondition. The error response includes Google's sanitized `grpc-message` (when supplied).

## Disclaimer & License

Independent open-source community project, not affiliated with Google. See [DISCLAIMER.md](DISCLAIMER.md) and [LICENSE](LICENSE).
