---
name: agy-gemini-app
description: Manage Gemini App OAuth sign-in, quota, and routing switches, or offload reviews, search, PDFs/images, and media generation via mcp-gemini-app.
---

# agy-gemini-app (Gemini App Bridge for Antigravity)

Use this skill when the user wants to:
- Sign in to Google Gemini App, toggle which capabilities route through Gemini App, or inspect live subscription tier and rolling quota windows without running terminal commands.
- Offload image generation/editing, web search, YouTube summaries, or heavy reasoning/research (`gemini-app-worker`) to their separate **Gemini App** subscription quota (`mcp-gemini-app`).

## 1. Zero-CLI Settings & Account Panel

- **Open Settings / Account / Quota UI**: Call `gemini_account` with `{}` (or `gemini_quota` when signed in).
  - In **Antigravity App / IDE**, this renders the **Gemini App** Settings panel (also accessible from the side pane `+` menu and left sidebar) with:
    - **Account**: one-click **Sign in with Google**, live signed-in email & tier badge, one-click **Accept Gemini Terms**, headless/SSH redirect URL paste, and **Sign Out**.
    - **Tool Routing**: five live ON/OFF switches persisted per profile (`--profile antigravity` in `~/.gemini-app2api-mcp/settings.json`):
      - **Image Generation (Nano Banana)** (default ON)
      - **Music Generation (Lyria)** (default ON)
      - **Video Generation (Veo)** (default ON; AI Plus / Pro / Ultra; temporary chat)
      - **Google Search** (default ON)
      - **YouTube Summary** (default OFF; opt-in non-temporary chat with best-effort cleanup due to third-party video prompt-injection risk)
    - **Worker Subagent**: default model selector (`Auto (by plan)` or any eligible model for the active plan) used by `gemini-app-worker` / `ask_gemini` when `model` is omitted.
    - **Usage & Models**: live rolling quota bars and collapsible available models list.
- **Explicit sign-in (works in both App and `agy` CLI)**: When the user asks to sign in, or when a tool returns `[MCP_AUTH_REQUIRED]`, call `gemini_account` with `{"action": "login"}` to start Google OAuth and immediately present the browser sign-in URL (for headless/SSH without UI, run `npx -y mcp-gemini-app login --remote`).
- **Never ask the user to export Chrome cookies or grant Keychain access**: `mcp-gemini-app` uses official Google OAuth + native HTTP/2 only, storing credentials locally in `~/.gemini-app2api-mcp/auth.json` (`0600`).

## 2. Automatic Capability Routing (`rules/AGENTS.md`)

Always-on routing rules in `rules/AGENTS.md` inspect which `agy-gemini-app_mcp` tools are currently enabled in `<mcp_servers>`:

| Feature Switch | MCP Tool | When ON | When OFF |
|---|---|---|---|
| **Image Generation (Nano Banana)** | `gemini_generate_image` | Route image generation/editing to `gemini_generate_image` instead of built-in `image-generator` | Use built-in `image-generator` |
| **Music Generation (Lyria)** | `gemini_generate_music` | Generate original MP3/MP4 music tracks (with optional album cover art) via Lyria 3.5 | Disabled (prompt user to enable in panel) |
| **Video & GIF Generation (Veo / Omni 1.2)** | `gemini_generate_video` | Generate 16:9/9:16 MP4 videos or animated GIFs (optional up to 5 reference images + 1 reference video + thumbnail) via Veo / Omni 1.2 (AI Plus / Pro / Ultra) | Disabled (prompt user to enable in panel) |
| **Google Search** | `gemini_search` | Route web search to `gemini_search` instead of built-in `search_web` | Use built-in `search_web` |
| **YouTube Summary** | `gemini_youtube` | Route YouTube video summaries/analysis to `gemini_youtube` | Use native tools |
| **Worker Subagent (always available)** | `ask_gemini` | Delegate heavy reviews/research to `gemini-app-worker` (uses configured Worker Default Model) | N/A (select default model in panel) |

For general tasks, if a tool is not available or returns `[FEATURE_DISABLED]`, treat that switch as OFF and fall back to Antigravity's built-in tools immediately. If the user explicitly asked to use Gemini App and a feature is disabled or returns `[MCP_AUTH_REQUIRED]`, do not silently switch to Antigravity's built-in quota; tell the user to enable the switch or sign in via the **Gemini App** panel.

## 3. Tier & Feature Boundaries

- **Subscription tiers**: Free accounts route to `gemini-auto` (no thinking control; legacy `gemini-helium-low` aliases here); confirmed Google AI Plus accounts default omitted `model` to `gemini-helium`; Pro / Ultra accounts unlock `gemini-neon` and eligible `gemini-carbon`.
- **Attachments**: Supports PNG, JPEG, WebP, GIF, and native PDF (`application/pdf`) documents (up to 16 combined images + PDFs per `ask_gemini` call, up to 10 reference images for `gemini_generate_image`, up to 5 reference images + 1 reference video for `gemini_generate_video`, `20 MiB` each).
- **Unofficial interoperability tool**: Not affiliated with or endorsed by Google. For multi-account pooling and failover, use the self-hosted `gemini-app2api` gateway's `/mcp` endpoint instead.
