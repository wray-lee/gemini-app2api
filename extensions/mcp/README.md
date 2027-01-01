<p align="center">
  <img src="https://raw.githubusercontent.com/ShawTim/gemini-app2api/main/extensions/antigravity/assets/logo.png" alt="mcp-gemini-app" width="112" />
</p>

# mcp-gemini-app

[![npm](https://img.shields.io/npm/v/mcp-gemini-app?logo=npm&label=mcp-gemini-app)](https://www.npmjs.com/package/mcp-gemini-app)
[![GitHub Stars](https://img.shields.io/github/stars/ShawTim/gemini-app2api?style=social)](https://github.com/ShawTim/gemini-app2api)

> Part of **[gemini-app2api](https://github.com/ShawTim/gemini-app2api)** — need multi-account pooling, automatic failover, or a trilingual Admin Console? Star & see the [main repository](https://github.com/ShawTim/gemini-app2api).

Zero-dependency local **MCP (Model Context Protocol)** server for Google Gemini over direct HTTP/2 (`stdio` transport — no public domain, no local server port, no Docker, and zero external npm dependencies).

Give **Claude Code**, **Cursor**, **Codex**, **OpenCode**, **Antigravity**, or any MCP-compatible client direct access to your Google Gemini subscription (**AI Pro**, **AI Ultra**, **AI Plus**, or **Free**) for 256k second-opinion reviews, multimodal image inspection, native Nano Banana image generation/editing, native Lyria 3.5 music generation, native Veo video generation, Google Search grounding with verified citations, interactive MCP App account/settings UI, and live quota checks.

## Tools Exposed

| Tool | Description |
|---|---|
| `ask_gemini` | Ask Gemini (`gemini-neon`, `gemini-carbon` (eligible Google AI Pro / Ultra accounts), `gemini-helium`, or `gemini-auto` (legacy `gemini-helium-low` and `gemini-flash-lite` alias here)) with optional `system` instructions, `thinking_level` (`0`, `1`, `2`, `4` or `off`/`none`/`minimal`/`low`/`medium`/`high`/`xhigh`; `4` = `medium`, `2` = `high`/`xhigh`; ignored by `gemini-auto`), and up to 16 PNG/JPEG/WebP/GIF images (`path` or `data:` URL; GIFs pass through unchanged with upstream first-frame handling). When `model` is omitted, uses the configured Worker Default Model (or automatic plan-aware default). |
| `gemini_search` | Run a Google Search-grounded query via Gemini Auto (`native_search`, temporary chat) and return the answer with a verified Markdown `Sources` list. |
| `gemini_generate_image` | Generate or edit images natively via Google Nano Banana (`aspect_ratio`, optional `quality`: `"auto"` / `"high"` / `"hd"` / `"standard"` for account tier routing, not a resolution guarantee, up to 10 reference `images`, and optional create-only `output_path`). |
| `gemini_generate_music` | Generate full original music tracks natively via Google Lyria 3.5 (`format`: `mp3` or `mp4` with album art, optional `include_cover`, and create-only `output_path` / `cover_output_path`). |
| `gemini_generate_video` | Generate original MP4 videos or animated GIFs natively via Google Veo / Omni 1.2 (`format`: `mp4` default or `gif`; `aspect_ratio`: `16:9` or `9:16`; optional up to `5` reference `images` + `1` reference `videos` for I2V/V2V conditioning, `include_thumbnail`, and create-only `output_path` / `thumbnail_output_path`; requires AI Plus / Pro / Ultra; non-temporary chat with best-effort `DeleteConversation` cleanup). |
| `gemini_youtube` *(opt-in)* | Watch and analyze a public YouTube video via Google native `youtube_tool` with best-effort post-turn `DeleteConversation` cleanup. **Off by default** — enable with `GEMINI_MCP_NATIVE_YOUTUBE=1`, `--enable-youtube`, or the interactive settings panel. |
| `gemini_quota` | Check your Google Gemini subscription tier (`Free`, `AI Plus`, `AI Pro`, `AI Ultra`) and remaining quota windows. |
| `gemini_account` | Open the interactive MCP App Account & Settings panel (Google OAuth sign-in/out, signed-in account email, Gemini Terms acceptance, profile-scoped Tool Routing switches, Worker Default Model selector, live quota windows, and the chat-privacy reminder with Gemini History status) or check/manage account state. |

> **Opt-in risk note for `gemini_youtube`**: Google's upstream protocol has no YouTube-only scope; each `gemini_youtube` turn temporarily disables `temporaryChat` with global native tools enabled. `mcp-gemini-app` rejects and withholds any response reporting non-YouTube tools and runs best-effort `DeleteConversation` cleanup afterward, but it cannot prevent Google server-side from attempting connected personal Workspace extensions (e.g. Gmail/Drive) under prompt injection, and a cleanup network failure can leave that conversation in Gemini history (`conversationCleanedUp: false`). Only opt in for trusted clients, or disable personal Workspace extensions / use a dedicated Google account.

## Chat Privacy, Gemini History & Memory

> **Explicit models require Gemini History ON.** `gemini-neon`, `gemini-helium`, `gemini-carbon`, Veo `gemini_generate_video`, and opt-in `gemini_youtube` run as **normal Gemini conversations, not temporary chats** (Veo and YouTube run best-effort `DeleteConversation` cleanup automatically), so Google may store prompts, code and tool results in **Gemini History** on the signed-in Google account. `gemini-auto`, Search, Image, and Music all use temporary chat.

- **Use a dedicated Google account** for coding agents instead of your primary personal account.
- **Keep Gemini History ON** if you use explicit models (`gemini-neon`, `gemini-helium`, `gemini-carbon`) or `gemini_youtube`: when History is off, Google forces Auto model selection and those calls fail until History is turned on (via the confirmed toggle in the panel or at [Google Gemini Activity](https://myactivity.google.com/product/gemini)). No automatic or background History changes ever occur.
- **Keep Gemini Memory (Personal Intelligence) OFF** for coding/API accounts so unrelated conversations do not cross-contaminate via Google's account-level Memory (`enable_personal_context_gemini`).

### Automatic History & Memory checks in the panel (Direct OAuth only)

- When signed in under **Direct OAuth**, opening the panel runs one automatic, throttled (30s) `check_privacy` lookup for **Gemini History** (`field 5`), **Gemini Memory** (`field 78`), and **Media Watermark** (`field 185`, `enable_visible_watermark`). When History is ON and Memory is OFF, the panel stays clean with no extra warning card; **Media Watermark** appears as a compact status & 2-step confirmed toggle (`Lock off` / `Turn off` / `Turn on`, removing only the visible corner logo while invisible SynthID/C2PA remains) inside the **Account** card. (Google's split **Model Training** setting is not exposed over mobile OAuth — manage it at [Google Gemini Activity](https://myactivity.google.com/product/gemini).)
- If **History is OFF**, the panel shows a warning with an explicit 2-step confirmed **Turn on History** action (`set_history`, read-back verified) alongside a link to [Google Gemini Activity](https://myactivity.google.com/product/gemini). The signed-in **Account** card also provides a compact 2-step confirmed History ON/OFF toggle.
- If **Memory is ON**, the panel shows a warning with a one-click **Turn off Memory** action (`set_memory`, `enabled: false` only) requiring explicit confirmation (`confirmed: true`), current `expected_account_epoch`, matching `expected_server_instance_id`, and read-back verification. If any privacy check fails to complete, a compact retry prompt lets you recheck.
- History/Memory/Watermark snapshots are memory-only for the current server run and Direct account epoch, dropped on account change/sign-out/restart, and never written to `settings.json`.
- No model-callable tool can read or modify History/Memory/Watermark: `check_privacy` / `check_history` / `set_history` / `set_memory` / `set_watermark` live behind the app-UI-only `gemini_account_ui_action` boundary (`_meta.ui.visibility: ["app"]`), and `gemini_account` / `gemini_quota` results stay free of privacy preference state.
- **Only connect this server to an MCP host you trust that honours app-only tool visibility** (MCP Apps / `_meta.ui.visibility: ["app"]`). Server-side gating only blocks clients that do not declare the MCP UI capability; there is no cryptographic separation between a model and an app-only tool — the boundary is host-enforced.
- **Gateway mode never queries a Google account and renders no Direct OAuth privacy card.** Pool accounts belong to the Gateway — manage pool account History & Memory in the Gateway **Admin Panel → Accounts**.
- `npx mcp-gemini-app login` prints the privacy notice on **stderr** after sign-in, so stdout stays one machine-readable line for pipelines/JSON (and MCP `stdio` framing is never touched). Headless `agy` UI-less surfaces get no injected reminder.

## Quick Start (100% Local `stdio`)

### 1. Sign in once with Google OAuth

```bash
npx -y mcp-gemini-app login
```

On a headless VPS / remote SSH box, use manual callback paste:

```bash
npx -y mcp-gemini-app login --remote
```

Credentials are saved locally with `0600` permissions at `~/.gemini-app2api-mcp/auth.json`. Completing `mcp-gemini-app login` also submits acceptance of native Google Gemini Terms of Service (disclosed in the login prompt; pass `--no-accept-terms` for sign-in only) and prints the chat-privacy notice (EN / 繁體中文 / 简体中文) to **stderr**: explicit models, Veo video, and YouTube summary require Gemini History ON and run as normal Gemini chats, so prefer a dedicated Google account (`gemini-auto`, Search, Image, and Music use temporary chat).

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
npx -y mcp-gemini-app proxy    # Start local Direct OAuth bridge (127.0.0.1:49690)
npx -y mcp-gemini-app antigravity-routing enable --direct  # Route Antigravity via Direct Bridge
```

- **Antigravity Direct OAuth Bridge**: In Antigravity Direct OAuth mode, clicking **Enable for Antigravity** in the **Antigravity Model Routing** card (`gemini_account`) automatically starts the built-in loopback OpenAI bridge inside `mcp-gemini-app` — no separate terminal process or Gateway required. It auto-starts and stops with Antigravity with automatic leader/follower handoff across windows; click **Disable & Restore** (or run `antigravity-routing disable`) before disabling or removing the plugin so `~/.gemini/config/config.json` is cleanly restored. If you prefer an independent persistent process (or are using CLI routing outside the MCP panel), `npx -y mcp-gemini-app proxy` remains available alongside `npx -y mcp-gemini-app antigravity-routing enable --direct`, `status`, and `disable [--force]`. Bridge port and dedicated loopback bearer key are stored in `~/.gemini-app2api-mcp/direct-bridge.json` (`0600`).

## Bridge runtime updates

The app-only **Check npm** action compares the installed `mcp-gemini-app` version with its public npm `latest` metadata. Enable automatic checks with `GEMINI_APP_CHECK_UPDATES=1` in the MCP server environment. Checks run when the panel opens and daily while visible, with a 24-hour in-process cache. No automatic installation or Google login is involved. Use your package manager or change the npx package to `mcp-gemini-app@latest` and restart the MCP server when idle.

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
