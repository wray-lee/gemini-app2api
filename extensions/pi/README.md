<p align="center"><img src="https://raw.githubusercontent.com/ShawTim/gemini-app2api/main/extensions/antigravity/assets/logo.png" alt="pi-gemini-app" width="112" /></p>

# `pi-gemini-app` — Gemini App for Pi and GooeyPi

[![npm](https://img.shields.io/npm/v/pi-gemini-app)](https://www.npmjs.com/package/pi-gemini-app) · [Pi Packages](https://pi.dev/packages/pi-gemini-app?name=pi-gemini-app)

![Pi extension](https://raw.githubusercontent.com/ShawTim/gemini-app2api/main/docs/assets/pi-extension.jpg)

Unofficial, not affiliated with Google. Use your own eligible account. The extension connects to Gemini directly over HTTP/2 in the Pi process. No gateway, background daemon, shell execution or extra npm runtime dependencies. For a multi-account pool and an OpenAI-compatible API, use [the gateway](https://github.com/ShawTim/gemini-app2api).

## Install and sign in

```bash
pi install npm:pi-gemini-app
```

Alternatively, `pi install git:github.com/ShawTim/gemini-app2api`, or run `pi -e ./extensions/pi` from a local checkout. To load it permanently, add the absolute path to `extensions/pi` under `extensions` in `~/.pi/agent/settings.json`.

Run `/login gemini-app` inside Pi. Complete OAuth in the browser. On SSH, paste the entire localhost redirect URL back into Pi when prompted. Pi manages credential storage and refresh. To use your own desktop OAuth client, set `GEMINI_OAUTH_CLIENT_ID` and `GEMINI_OAUTH_CLIENT_SECRET`.

**Terms:** Signing in automatically submits acceptance of the Google Gemini Terms of Service for this account. Sign in only if you intend to accept. Temporary `TOS_*` errors are deferred.

**Privacy:** Use a dedicated Google account. Neon, Carbon and both Helium models require Gemini History ON and use regular chats (Google may save code, prompts, files and tool results even with prefix caching off). Turning History off causes Google to force Auto for explicit models. On login, a warning appears only if History is detected as OFF; never enters model output. [Manage History](https://myactivity.google.com/product/gemini) or check status with `/gemini-history`.

## Models

| Model | Context / max output | Notes |
|---|---|---|
| `gemini-neon` | 256,000 / 16,384 | Pro; `gemini-argon` aliases here |
| `gemini-carbon` | 256,000 / 16,384 | Eligible Pro / Ultra; context is Neon's advisory figure, not independently measured |
| `gemini-helium` | 256,000 / 16,384 | FAST; `gemini-hydrogen` is the legacy name |
| `gemini-helium-low` | 128,000 / 16,384 | FAST pinned to low thinking, ignores thinking hints |
| `gemini-flash-lite` | 128,000 / 8,192 | Mode 6, may resolve to Auto |
| `gemini-auto` | 128,000 / 8,192 | Google selects the model |

Free: Auto and Helium Low. Plus: adds Helium and Flash Lite. Pro/Ultra: all listed, subject to actual entitlement. Tier is checked at login. All support text, tools and PNG/JPEG/static WebP/GIF input. Animated GIFs may use only the first frame. No APNG or animated WebP. Token usage is estimated locally, excluding images and tool schemas. Pi supports proactive compaction, `413` recovery and `/compact`.

## Commands and options

- `/gemini-quota` — show plan, usage and reset times.
- `/gemini-history [status]` — read-only check of Gemini History (`ON` / `OFF` / `Unknown`). Never modifies account settings.
- `/gemini-thoughts [on|off|toggle|status]` — stream verified thoughts for this session. `GEMINI_PI_STREAM_THOUGHTS=1` enables it at startup. Streaming thoughts prevents automatic retries after output starts.
- `GEMINI_PI_PREFIX_CACHE=0` — disable stateless in-memory prefix caching (enabled by default; reuses exact text and tool prefixes in RAM so multi-turn sessions send only the new delta and avoid creating a new Gemini history chat on every turn). Saves prompt bytes, not necessarily quota. Reports `cacheRead` without reducing `totalTokens`. `cacheRetention: "none"`, media, Auto and structured output bypass it. Stale handles fall back before output.
- `GEMINI_APP_CHECK_UPDATES=1` — optionally check npm at session start and notify in the host UI. No automatic installation. For npm installs use `pi update npm:pi-gemini-app`.
