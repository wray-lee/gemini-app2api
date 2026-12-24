<p align="center">
  <img src="https://raw.githubusercontent.com/ShawTim/gemini-app2api/main/extensions/antigravity/assets/logo.png" alt="openclaw-gemini-app" width="112" />
</p>

# openclaw-gemini-app

[![npm](https://img.shields.io/npm/v/openclaw-gemini-app?logo=npm&label=openclaw-gemini-app)](https://www.npmjs.com/package/openclaw-gemini-app)
[![ClawHub](https://img.shields.io/badge/ClawHub-openclaw--gemini--app-F97316)](https://clawhub.ai/shawtim/plugins/openclaw-gemini-app)
[![GitHub Stars](https://img.shields.io/github/stars/ShawTim/gemini-app2api?style=social)](https://github.com/ShawTim/gemini-app2api)

> Part of **[gemini-app2api](https://github.com/ShawTim/gemini-app2api)** — need multi-account pooling, automatic failover, or a self-hosted Gateway? Star & see the [main repository](https://github.com/ShawTim/gemini-app2api).

![openclaw-gemini-app — Native OpenClaw Provider Plugin for Gemini over Direct HTTP/2](https://raw.githubusercontent.com/ShawTim/gemini-app2api/main/docs/assets/openclaw-extension.jpg)

Zero-dependency native Google Gemini HTTP/2 provider plugin for **OpenClaw** (`openclaw`). Connect your Google Gemini subscription (**AI Pro**, **AI Ultra**, or **Free**) directly in-process via OAuth—no local gateway server, no Docker, and zero external npm dependencies.

## Install

### From ClawHub (recommended)

```bash
openclaw plugins install openclaw-gemini-app
```

### Directly from npm

```bash
openclaw plugins install npm:openclaw-gemini-app
```

## Sign In & Select a Model

```bash
openclaw models auth login --provider gemini-app
```

Both local browser OAuth and remote/headless VPS copy-paste redirect URL flows are supported.

> **Terms of Service Notice**: Completing `openclaw models auth login --provider gemini-app` exchanges a scoped Gemini credential and submits acceptance of the native Google Gemini Terms of Service on behalf of the signed-in account (disclosed in the sign-in prompt). Sign in only with an eligible account whose Terms of Service you intend to accept.

Once authenticated, select any `gemini-app/*` model in OpenClaw:

| Model ID | Context Window | Notes |
|---|---:|---|
| `gemini-app/gemini-neon` | `256,000` | High-capability Gemini 4 Neon (`PRO`, Google AI Pro / Ultra; thinking supported; `gemini-argon` aliases here; omitted at login on Free and Plus) |
| `gemini-app/gemini-carbon` | `256,000` | Gemini 4 Carbon (eligible Google AI Pro / Ultra accounts; left out of the model list written at login for Free and Plus accounts, while the static catalog in `openclaw.plugin.json` and the dynamic catalog still list it) |
| `gemini-app/gemini-helium` | `256,000` | Fast Gemini 4 Helium (`FAST`, ~2× faster and lower quota usage) |
| `gemini-app/gemini-auto` | `128,000` | Dynamic routing (default for Free-tier Google accounts; legacy `gemini-helium-low` and `gemini-flash-lite` alias here) |

## Privacy & Gemini History

**Where your chats go:** explicit models (`gemini-app/gemini-neon`, `gemini-app/gemini-carbon`, `gemini-app/gemini-helium`) require **Gemini History ON** and run as ordinary Google Gemini chats, so prompts, source code, file contents, and tool results may be saved in the selected Google account's **Gemini History**. Only `gemini-app/gemini-auto` requests use temporary chat, and temporary chat is not a guarantee of zero retention.

- **Use a dedicated Google account** for coding agents.
- **Keep Gemini History ON for explicit models:** turning Gemini History off at <https://myactivity.google.com/product/gemini> causes Google to force Auto model selection, so explicit models fail until History is turned back on.
- **Where the notice appears:** the full notice is included in the sign-in notes and in the `gemini-app` auth hint (`openclaw models auth login --provider gemini-app` / auth wizard). For an already signed-in account on first use after upgrading, the notice is logged once per host process **only** when the host exposes `api.logger` (`warn`/`info`); no host log channel means no log line is written (stdout and stream output are never touched, and the login notes already display the full notice, so it is never repeated right after sign-in). This plugin deliberately registers only its existing `/gemini-quota` host command — the privacy notice is not an extra command and is not exposed to the model as a tool.
- **No History management from this plugin:** the plugin never changes your Google account or History settings and never exposes a History tool the model can call. Manage History yourself at Google Activity.

## Features

- **Native HTTP/2 gRPC transport**: Direct in-process connection with 15s HTTP/2 `PING` + TCP keepalives and bounded automatic recovery.
- **Built-in Proxy Support**: Honors standard `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, and `NO_PROXY` environment variables via zero-dependency HTTP `CONNECT` tunneling.
- **Full Tool Calling & Multimodal Images**: Up to 256 caller tool declarations (512 KiB / 16,384 nodes), strict schema validation, hallucinated tool-result suppression, and parallel HTTP/2 multimodal image uploads (static PNG/JPEG/WebP and native pass-through GIF up to 20 MiB per image with per-account in-memory Blob-ID caching; animated GIFs rely on upstream first-frame handling).
- **Live Quota Integration**: Integrates with OpenClaw's `/usage` quota snapshot (`GetUsageInfo` + subscription tier detection) and exposes `/gemini-quota`.
- **Human-Only Conversation Cleanup**: Retired/evicted prefix-cache conversations and non-cached/failed/aborted turns are automatically deleted upstream in the background (enabled by default; opt out via `GEMINI_AUTO_DELETE_CONVERSATIONS=0`). Also exposes the human-only `/gemini-clear-chats [confirm]` command (no LLM-callable delete-all tool is ever registered).
- **Prefix Caching (On by Default)**: Enabled by default; opt out via plugin config `{ "prefixCache": false }` or `GEMINI_OPENCLAW_PREFIX_CACHE=0`. Reuses in-memory Robin continuation handles (up to 60 minutes idle or 3 hours total) across exact-matching multi-turn text and tool-loop prefixes so sessions send only the new delta and avoid creating a new Gemini history chat on every turn (prompt-payload savings only; no guaranteed proportional drop in weekly quota; the cache stores no retrievable responses, but explicit `gemini-neon`/`gemini-carbon`/`gemini-helium` turns are persisted in the Google account's Gemini history — `gemini-auto` requests use `temporaryChat: true` with `1014` continuation). Strictly scoped to each verified `requestAuth` credential snapshot with automatic pre-output fallback and accurate `input`/`cacheRead`/`totalTokens` accounting.
- **Zero Runtime Dependencies**: Pure Node.js `>=22` ESM.

## Update notices

Set `GEMINI_APP_CHECK_UPDATES=1` to check the public npm registry at plugin registration when a host logger is available. Disabled by default. At most one check per running process per day. Use the host plugin manager to install updates.

## Optional Configuration & Environment Variables

- Plugin config `prefixCache` (`boolean`, default `true`) or `GEMINI_OPENCLAW_PREFIX_CACHE=0`: Toggle stateless in-memory Robin prefix caching (on by default).
- `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`: Route outbound Google OAuth and HTTP/2 calls through an HTTP(S) proxy.
- `GEMINI_OAUTH_CLIENT_ID` / `GEMINI_OAUTH_CLIENT_SECRET`: Optional custom OAuth client override.

## Disclaimer & License

Independent open-source community project, not affiliated with Google. See [DISCLAIMER.md](DISCLAIMER.md) and [LICENSE](LICENSE).
