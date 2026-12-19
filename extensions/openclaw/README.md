<p align="center">
  <img src="https://raw.githubusercontent.com/ShawTim/gemini-app2api/main/extensions/antigravity/assets/logo.png" alt="openclaw-gemini-app" width="112" />
</p>

# openclaw-gemini-app

[![npm](https://img.shields.io/npm/v/openclaw-gemini-app?logo=npm&label=openclaw-gemini-app)](https://www.npmjs.com/package/openclaw-gemini-app)
[![ClawHub](https://img.shields.io/badge/ClawHub-openclaw--gemini--app-F97316)](https://clawhub.ai/shawtim/plugins/openclaw-gemini-app)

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
| `gemini-app/gemini-flash-lite` | `128,000` | Lightweight model for quick tasks |
| `gemini-app/gemini-auto` | `128,000` | Dynamic routing (automatically selected for Free-tier Google accounts) |

## Features

- **Native HTTP/2 gRPC transport**: Direct in-process connection with 15s HTTP/2 `PING` + TCP keepalives and bounded automatic recovery.
- **Built-in Proxy Support**: Honors standard `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, and `NO_PROXY` environment variables via zero-dependency HTTP `CONNECT` tunneling.
- **Full Tool Calling & Multimodal Images**: Up to 256 caller tool declarations (512 KiB / 16,384 nodes), strict schema validation, hallucinated tool-result suppression, and parallel HTTP/2 multimodal image uploads (static PNG/JPEG/WebP and native pass-through GIF up to 20 MiB per image with per-account in-memory Blob-ID caching; animated GIFs rely on upstream first-frame handling).
- **Live Quota Integration**: Integrates with OpenClaw's `/usage` quota snapshot (`GetUsageInfo` + subscription tier detection) and exposes `/gemini-quota`.
- **Opt-in Prefix Caching (`temporaryChat: true`)**: Disabled by default. Enable via plugin config `{ "prefixCache": true }` or `GEMINI_OPENCLAW_PREFIX_CACHE=1` to reuse ephemeral in-memory Robin continuation handles across exact-matching multi-turn text and tool-loop prefixes (prompt-payload savings only; no guaranteed proportional drop in weekly quota; zero Gemini history saved). Strictly scoped to each verified `requestAuth` credential snapshot with automatic pre-output fallback and accurate `input`/`cacheRead`/`totalTokens` accounting.
- **Zero Runtime Dependencies**: Pure Node.js `>=22` ESM.

## Optional Configuration & Environment Variables

- Plugin config `prefixCache` (`boolean`, default `false`) or `GEMINI_OPENCLAW_PREFIX_CACHE=1`: Opt in to stateless in-memory Robin prefix caching.
- `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`: Route outbound Google OAuth and HTTP/2 calls through an HTTP(S) proxy.
- `GEMINI_OAUTH_CLIENT_ID` / `GEMINI_OAUTH_CLIENT_SECRET`: Optional custom OAuth client override.

## Disclaimer & License

Independent open-source community project, not affiliated with Google. See [DISCLAIMER.md](DISCLAIMER.md) and [LICENSE](LICENSE).
