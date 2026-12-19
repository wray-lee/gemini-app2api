<p align="center">
  <img src="https://raw.githubusercontent.com/ShawTim/gemini-app2api/main/extensions/antigravity/assets/logo.png" alt="mcp-gemini-app" width="112" />
</p>

# mcp-gemini-app

[![npm](https://img.shields.io/npm/v/mcp-gemini-app?logo=npm&label=mcp-gemini-app)](https://www.npmjs.com/package/mcp-gemini-app)

Zero-dependency local **MCP (Model Context Protocol)** server for Google Gemini over direct HTTP/2 (`stdio` transport — no public domain, no local server port, no Docker, and zero external npm dependencies).

Give **Claude Code**, **Cursor**, **Codex**, **OpenCode**, **Antigravity**, or any MCP-compatible client direct access to your Google Gemini subscription (**AI Pro**, **AI Ultra**, **AI Plus**, or **Free**) for 256k second-opinion reviews, multimodal image inspection, native Nano Banana image generation/editing, native Lyria 3.5 music generation, native Veo video generation, Google Search grounding with verified citations, interactive MCP App account/settings UI, and live quota checks.

## Tools Exposed

| Tool | Description |
|---|---|
| `ask_gemini` | Ask Gemini (`gemini-neon`, `gemini-carbon` (eligible Google AI Pro / Ultra accounts), `gemini-helium`, `gemini-flash-lite`, or `gemini-auto`) with optional `system` instructions, `thinking_level` (`0`–`2` or `off`–`high`), and up to 16 PNG/JPEG/WebP/GIF images (`path` or `data:` URL; GIFs pass through unchanged with upstream first-frame handling). When `model` is omitted, uses the configured Worker Default Model (or automatic plan-aware default). |
| `gemini_search` | Run a Google Search-grounded query via Gemini Helium (`native_search`) and return the answer with a verified Markdown `Sources` list. |
| `gemini_generate_image` | Generate or edit images natively via Google Nano Banana (`aspect_ratio`, optional `quality`: `"auto"` / `"high"` / `"hd"` / `"standard"` for 2K Pro/Ultra vs 1K Plus/Free tier routing, up to 4 reference `images`, and optional create-only `output_path`). |
| `gemini_generate_music` | Generate full original music tracks natively via Google Lyria 3.5 (`format`: `mp3` or `mp4` with album art, optional `include_cover`, and create-only `output_path` / `cover_output_path`). |
| `gemini_generate_video` | Generate original MP4 videos or animated GIFs natively via Google Veo (`format`: `mp4` default or `gif`; `aspect_ratio`: `16:9` or `9:16`; optional up to `3` reference `images` for I2V/R2V, `include_thumbnail`, and create-only `output_path` / `thumbnail_output_path`; requires AI Plus / Pro / Ultra; uses a non-temporary conversation for async polling with best-effort `DeleteConversation` cleanup — cleanup failures are reported via `_meta.conversationCleanedUp: false` without discarding the output). |
| `gemini_youtube` *(opt-in)* | Watch and analyze a public YouTube video via Google native `youtube_tool` with best-effort post-turn `DeleteConversation` cleanup. **Off by default** — enable with `GEMINI_MCP_NATIVE_YOUTUBE=1`, `--enable-youtube`, or the interactive settings panel. |
| `gemini_quota` | Check your Google Gemini subscription tier (`Free`, `AI Plus`, `AI Pro`, `AI Ultra`) and remaining quota windows. |
| `gemini_account` | Open the interactive MCP App Account & Settings panel (Google OAuth sign-in/out, signed-in account email, Gemini Terms acceptance, profile-scoped Tool Routing switches, Worker Default Model selector, and live quota windows) or check/manage account state. |

> **Opt-in risk note for `gemini_youtube`**: Google's upstream protocol has no YouTube-only scope; each `gemini_youtube` turn temporarily disables `temporaryChat` with global native tools enabled. `mcp-gemini-app` rejects and withholds any response reporting non-YouTube tools and runs best-effort `DeleteConversation` cleanup afterward, but it cannot prevent Google server-side from attempting connected personal Workspace extensions (e.g. Gmail/Drive) under prompt injection, and a cleanup network failure can leave that conversation in Gemini history (`conversationCleanedUp: false`). Only opt in for trusted clients, or disable personal Workspace extensions / use a dedicated Google account.

## Quick Start (100% Local `stdio`)

### 1. Sign in once with Google OAuth

```bash
npx -y mcp-gemini-app login
```

On a headless VPS / remote SSH box, use manual callback paste:

```bash
npx -y mcp-gemini-app login --remote
```

Credentials are saved locally with `0600` permissions at `~/.gemini-app2api-mcp/auth.json`. Completing `mcp-gemini-app login` also submits acceptance of native Google Gemini Terms of Service (disclosed in the login prompt; pass `--no-accept-terms` for sign-in only).

### 2. Register in your MCP client

#### Claude Code
```bash
claude mcp add gemini-app -- npx -y mcp-gemini-app
```

#### Cursor / Windsurf / Antigravity / Claude Desktop (`mcp.json`)
```json
{
  "mcpServers": {
    "gemini-app": {
      "command": "npx",
      "args": ["-y", "mcp-gemini-app"]
    }
  }
}
```

## CLI Utilities

```bash
npx -y mcp-gemini-app status   # Check auth status & token validity
npx -y mcp-gemini-app quota    # Print subscription tier & remaining quota
npx -y mcp-gemini-app logout   # Remove locally stored credentials
```

## Environment Variables & Flags

- `--profile <name>`: Isolate persisted feature routing toggles and Worker Default Model settings per client profile in `settings.json` (e.g. `--profile antigravity`; default: `default`).
- `--enable-youtube`: Opt in and expose `gemini_youtube` for this session.
- `GEMINI_MCP_HOME`: Override credential & settings directory (default: `~/.gemini-app2api-mcp`).
- `GEMINI_MCP_AUTH_PATH`: Explicit path to `auth.json` (also supports pointing at an existing Pi or CLI `auth.json` read-only).
- `GEMINI_MCP_SETTINGS_PATH`: Explicit path to profile-scoped `settings.json` (default: `~/.gemini-app2api-mcp/settings.json`).
- `GEMINI_MCP_NATIVE_YOUTUBE`: Set to `1` to opt in and expose `gemini_youtube` (default: `0` / disabled).
- `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`: Standard outbound HTTP(S) proxy tunneling.

## Requirements

- Node.js `>= 22.0.0`

## Disclaimer & License

Independent open-source community project, not affiliated with Google. See [DISCLAIMER.md](DISCLAIMER.md) and [LICENSE](LICENSE).
