<div align="center">

<img src="extensions/antigravity/assets/logo.png" alt="Gemini App2API" width="120" />

# Gemini App2API

**Your coding agents. Your Gemini subscriptions. Zero-dependency native HTTP/2.**

Use your eligible Google Gemini accounts in **Antigravity**, **Pi**, **OpenClaw**, **OpenCode**, **Claude Code**, **Cursor**, **Cline**, **Roo Code**, **Codex CLI**, **MCP clients**, **standalone Unix CLI**, and OpenAI SDKs—via standalone in-process plugins/CLI (no server needed) or a self-hosted Node.js gateway with multi-account pooling, native multimedia generation (Nano Banana images, Lyria 3.5 music, Veo MP4/GIF video & image-to-video), native PDF/image/audio/video reading, and `POST /mcp`.

[![CI](https://github.com/ShawTim/gemini-app2api/actions/workflows/ci.yml/badge.svg)](https://github.com/ShawTim/gemini-app2api/actions/workflows/ci.yml)
[![pi-gemini-app on npm](https://img.shields.io/npm/v/pi-gemini-app?logo=npm&label=pi-gemini-app)](https://www.npmjs.com/package/pi-gemini-app)
[![pi-gemini-app on Pi Packages](https://img.shields.io/badge/Pi%20Packages-pi--gemini--app-6366F1)](https://pi.dev/packages/pi-gemini-app?name=pi-gemini-app)
[![openclaw-gemini-app on npm](https://img.shields.io/npm/v/openclaw-gemini-app?logo=npm&label=openclaw-gemini-app)](https://www.npmjs.com/package/openclaw-gemini-app)
[![openclaw-gemini-app on ClawHub](https://img.shields.io/badge/ClawHub-openclaw--gemini--app-F97316)](https://clawhub.ai/shawtim/plugins/openclaw-gemini-app)
[![opencode-gemini-app on npm](https://img.shields.io/npm/v/opencode-gemini-app?logo=npm&label=opencode-gemini-app)](https://www.npmjs.com/package/opencode-gemini-app)
[![mcp-gemini-app on npm](https://img.shields.io/npm/v/mcp-gemini-app?logo=npm&label=mcp-gemini-app)](https://www.npmjs.com/package/mcp-gemini-app)
[![gemini-app-cli on npm](https://img.shields.io/npm/v/gemini-app-cli?logo=npm&label=gemini-app-cli)](https://www.npmjs.com/package/gemini-app-cli)
![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-339933?logo=nodedotjs&logoColor=white)
![Zero Runtime Dependencies](https://img.shields.io/badge/runtime%20dependencies-0-0A84FF)
![Docker Ready](https://img.shields.io/badge/docker-ready-2496ED?logo=docker&logoColor=white)
[![License: MIT](https://img.shields.io/badge/license-MIT-64748B)](LICENSE)
[![Sponsor on GitHub](https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-EA4AAA?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/ShawTim)

**English** · [繁體中文](README.zh.md) · [简体中文](README.zh-CN.md) · [Quick Start](#quick-start) · [Account privacy](#account-privacy) · [Connect Client](#connect-your-client) · [Models & Quota](#quota-consumption) · [API Reference](docs/API_SUPPORT.md) · [Operations](docs/OPERATIONS.md)

</div>

> [!IMPORTANT]
> **Unofficial interoperability research project.** Not affiliated with or endorsed by Google. Sign in personally with your own eligible Google accounts—no credentials, tokens, or Google binaries are distributed. Read [DISCLAIMER.md](DISCLAIMER.md).

---

<a id="quick-start"></a>
## Quick Start

<a id="account-privacy"></a>
### Before signing in: personal use & account privacy

**Recommended for personal, self-hosted use on dedicated Google accounts.**

- **Local Gateway & extensions:** Zero prompt/reply storage on disk. Multi-turn continuation uses a **RAM-only prefix cache** (`60m` idle / `3h` max-age on the gateway) storing opaque continuation handles only.
- **Google upstream retention:** `gemini-auto`, Search, Image, and Music run in zero-history temporary chat (with `1014` continuation prefix caching on `gemini-auto`). Explicit models (**`gemini-neon` (default), `gemini-carbon`, `gemini-helium`**), Veo **Video/GIF generation**, and opt-in **YouTube analysis** require **Gemini History ON** and run as non-temporary chats (Veo and YouTube run best-effort `DeleteConversation` cleanup automatically, though cleanup failure can still leave a turn in Gemini History; API keys do **not** isolate users sharing an account, and neither `store: false` nor disabling prefix cache changes Google’s retention).
- **Request-triggered auto-delete (default ON):** Automatically deletes retired/evicted, uncached, failed, or aborted explicit-model conversations upstream on incoming requests or turn completions—with **zero background workers, timers, or daemons**. Toggle in **Admin Settings** or disable via `GATEWAY_AUTO_DELETE_CONVERSATIONS=0` (gateway) / `GEMINI_AUTO_DELETE_CONVERSATIONS=0` (extensions).
- **Human-only Clear ALL Conversations:** Manually wipe all saved Gemini conversations on an account via **Admin Panel → Accounts**, the **MCP App** panel (`gemini_account`), `gemini-app conversations clear-all`, `mcp-gemini-app conversations clear-all`, or `/gemini-clear-chats` in Pi/OpenClaw—never exposed to LLM-callable tools.

Check **every account** in your pool (including failover accounts):

1. **Keep History ON & set auto-delete:** Explicit models fail if History is off. Keep it on (you can toggle History with explicit confirmation in Admin Panel or MCP App, or manage it + Google’s native **auto-delete** at [Google Gemini Activity](https://myactivity.google.com/product/gemini); no automatic/background changes; [Google retention notice](https://support.google.com/gemini/answer/13278892?hl=en)).
2. **Turn off Memory & personal instructions:** Turn off **Memory** (1-click in Admin Panel / MCP App, or under **Settings → [Personal Intelligence](https://support.google.com/gemini/answer/16598625?hl=en)**) and disable personal **Instructions for Gemini** you don’t want on API calls.
3. **Disconnect personal apps:** Remove Gmail, Drive, Calendar, and Photos under **Customize → Connectors** ([guide](https://support.google.com/gemini/answer/13695044?hl=en)); enable `native_youtube` only for trusted callers.

Keep secrets out of prompts, keep Admin private, and disable `/mcp` if unused. Note: `native_search: true` always runs on `gemini-auto`. See [Security](SECURITY.md).

### Path A — Standalone Native Plugins & CLI (No Server Required)

![gemini-app2api — Zero-Dependency Native Extensions for Pi, OpenClaw, OpenCode, MCP & CLI](docs/assets/extensions-overview.jpg)

<a id="antigravity-plugin"></a><a id="pi-extension"></a><a id="openclaw-plugin"></a><a id="cli-package"></a>

| Host | Install / Run | Sign In & Key Commands | Links & Guide |
|---|---|---|---|
| **Antigravity (`agy-gemini-app`)** | `agy plugin install https://github.com/ShawTim/gemini-app2api/tree/main/extensions/antigravity` *(local: `agy plugin install ./extensions/antigravity`)* | One-click **Sign in with Google** in **Gemini App Bridge** panel · Tool Routing & **Worker Subagent (`ask_gemini`)** toggles · One-click Gateway Mode routing | [Guide](extensions/antigravity/README.md) · [MCP Runtime](extensions/mcp/README.md) |
| **Pi / GooeyPi** | `pi install npm:pi-gemini-app` | `/login gemini-app` · `/gemini-quota` | [npm](https://www.npmjs.com/package/pi-gemini-app) · [Pi Packages](https://pi.dev/packages/pi-gemini-app?name=pi-gemini-app) · [Guide](extensions/pi/README.md) |
| **OpenClaw** | `openclaw plugins install openclaw-gemini-app` *(or `npm:openclaw-gemini-app`)* | `openclaw models auth login --provider gemini-app` · `/usage` | [npm](https://www.npmjs.com/package/openclaw-gemini-app) · [ClawHub](https://clawhub.ai/shawtim/plugins/openclaw-gemini-app) · [Guide](extensions/openclaw/README.md) |
| **OpenCode & Magpie** | OpenCode V2: `opencode plugin add opencode-gemini-app` · Magpie: `magpie plugin add opencode-gemini-app` (no separate Gateway/Admin needed) | OpenCode: `/connect` (`gemini-app`) · Magpie: `magpie plugin login gemini-app` or UI Sign in | [npm](https://www.npmjs.com/package/opencode-gemini-app) · [Magpie](https://usemagpie.ai/p/opencode-gemini-app) · [Guide](extensions/opencode/README.md) |
| **Standalone MCP (stdio)** | `npx -y mcp-gemini-app` | `npx -y mcp-gemini-app login` · `quota` · trilingual MCP App UI (`gemini_account`) · `gemini_generate_{image,music,video}` | [npm](https://www.npmjs.com/package/mcp-gemini-app) · [Guide](extensions/mcp/README.md) |
| **Standalone CLI** | `npm i -g gemini-app-cli` *(or `npx -y gemini-app-cli ask "..."`)* | `gemini-app login` · `ask` · `search` · `image` · `--schema` · `--tools readonly` | [npm](https://www.npmjs.com/package/gemini-app-cli) · [Guide](extensions/cli/README.md) · [SKILL](extensions/cli/SKILL.md) |

All 6 standalone extensions run over direct single-account Google OAuth HTTP/2 with zero external runtime dependencies (no gateway server required; `15s` PING keepalives, `HTTPS_PROXY` support, 256 tools, parallel multimodal image & PDF uploads, automatic Free-tier `gemini-auto` routing). The **Antigravity plugin (`agy-gemini-app`)** adds an interactive trilingual (`EN`/`繁`/`简`) MCP App Settings & Quota panel with `hostContext.locale` auto-detection, profile-scoped Tool Routing toggles (Nano Banana images, Lyria 3.5 music, Veo MP4/GIF video & I2V, Google Search, YouTube summary), a one-click **Worker Subagent (`ask_gemini`)** toggle, one-click Antigravity model routing in **Gateway Mode**, and the bundled `gemini-app-worker` subagent. The standalone CLI (`gemini-app-cli`) is built for one-shot pipelines, CI, and bash-enabled coding agents—adding validated JSON Schema outputs (`--schema`), native Nano Banana image generation/editing (`image`), Lyria 3.5 music (`music`), Veo MP4/GIF video & I2V (`video --format mp4|gif`), local file/image/PDF attachments (`-f`/`-i`/`--pdf`), and an opt-in read-only workspace loop (`--tools readonly` with `read`/`grep`/`find`/`ls`, zero writes, zero shell execution).

### Path B — Self-Hosted Multi-Account OpenAI-Compatible & MCP Gateway

Need **multi-account pooling, automatic failover, sticky sessions, or an Admin console**? Run the self-hosted gateway. Requires **Node.js `>= 22`** (macOS / Linux / Windows / WSL2) or **Docker Compose**, plus one or more Google accounts with Gemini access (AI Studio API keys are a different service).

**Node.js:**

```sh
git clone https://github.com/ShawTim/gemini-app2api.git && cd gemini-app2api
npm ci --omit=dev --ignore-scripts
npm start
```

**Docker Compose:**

```sh
git clone https://github.com/ShawTim/gemini-app2api.git && cd gemini-app2api
read -r -s -p 'Admin password (>= 12 chars): ' GATEWAY_ADMIN_PASSWORD; echo
export GATEWAY_ADMIN_PASSWORD && docker compose up -d --build
```

<details>
<summary><strong>Or run pre-built GHCR image directly (<code>linux/amd64</code> &amp; <code>linux/arm64</code>)</strong></summary>

```sh
read -r -s -p 'Admin password (>= 12 chars): ' GATEWAY_ADMIN_PASSWORD; echo
docker run -d --name gemini-app2api --init --restart unless-stopped \
  -p 127.0.0.1:18989:18989 -p 127.0.0.1:18765:18765 \
  -v gemini-gateway-state:/data \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,noexec,nosuid,size=16m \
  -e GATEWAY_HOST=0.0.0.0 -e GATEWAY_CALLBACK_HOST=0.0.0.0 -e GATEWAY_ALLOW_REMOTE=1 \
  -e GATEWAY_PUBLIC_ORIGIN=http://127.0.0.1:18989 -e GATEWAY_ADMIN_PASSWORD \
  ghcr.io/shawtim/gemini-app2api:latest
```

See [Operations Guide](docs/OPERATIONS.md#docker--linux-loopback-publishing--linux-docker-本機發佈) for custom ports, TLS reverse proxies, and SSH tunneling.

</details>

**Finish setup in browser:** Open **http://127.0.0.1:18989/admin/** → **Accounts → + Google sign-in** → click **Test** to verify entitlement → **API keys → Create key**.

**Optional persistent chat (`GATEWAY_PERSISTENT_CHAT=1`)** uses non-temporary conversations and a current client version for ordinary chat turns. This restored Neon and Helium in live checks after temporary requests began resolving to Auto on 2026-12-18. Carbon still returned `MODEL_DOWNGRADE_REJECTED`. The existing continuation cache reuses conversations for up to 60 idle minutes. A durable ledger schedules deletion after the cursor expires, with a 5-minute margin and a 60-second sweep. Non-reused conversations are eligible for deletion after their turn. Failed deletions remain queued with backoff, and startup retries recorded conversations because in-memory cursors do not survive restart. Only IDs observed by this gateway are deleted. A corrupt ledger blocks startup, and storage or capacity failures reject new persistent turns.

**Privacy and scope** — Google stores these conversations in account history until deletion succeeds. Deletion is best effort and cannot guarantee immediate removal of Google-held copies or undo earlier use for memory, training or human review. Keep Activity remains an account-level choice. Use a dedicated account if accepting this trade-off. Media, native search, native YouTube, MCP media tools and account tests retain their existing temporary-chat behavior. Account tests can therefore still report downgrade rejection. The default is off.

---

<a id="connect-your-client"></a>
## Connect Your Client

| Setting | Value |
|---|---|
| **Base URL** | `http://127.0.0.1:18989/v1` *(or `http://gateway:18989/v1` inside Compose / your HTTPS proxy URL)* |
| **MCP Endpoint** | `http://127.0.0.1:18989/mcp` *(Streamable HTTP; toggleable in Admin **Settings**; stdio bridge via `bin/gemini-gateway mcp`)* |
| **API Key** | Client key from **API keys** *(authenticates both `/v1/*` and `/mcp`)* |
| **Models** | `gemini-neon` *(flagship Pro; `gemini-argon` aliases here)*, `gemini-carbon` *(Gemini 4 Carbon; eligible Google AI Pro / Ultra accounts)*, `gemini-helium` *(fast; legacy `gemini-hydrogen` aliases here)*, `gemini-auto` *(dynamic routing, zero saved history + `1014` prefix cache — first-class Free-tier default; legacy `gemini-helium-low` and `gemini-flash-lite` silently alias here)* ([reference mapping](docs/API_SUPPORT.md#reference-model-mapping-and-downstream-catalog-boundary)) |
| **Endpoints** | `GET /v1/models` · `POST /v1/chat/completions` · `POST /v1/responses` · `POST /v1/images/generations` · `POST /v1/music/generations` · `POST /v1/videos/generations` · `POST /mcp` ([full contract](docs/API_SUPPORT.md)) |

```sh
curl -fsS http://127.0.0.1:18989/v1/chat/completions \
  -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gemini-neon","messages":[{"role":"user","content":"Hello!"}]}'
```

<details>
<summary><strong>Client Recipes — MCP (Claude Code / Cursor / Windsurf / VS Code), Codex CLI, Cline / Roo Code, Cherry Studio, OpenAI SDKs</strong></summary>

- **MCP Clients (Streamable HTTP — Claude Code, Cursor, Windsurf, Cline)** — exposes `ask_gemini`, `gemini_search`, `gemini_generate_image`, and `gemini_quota` backed by your gateway's multi-account pool (strict JSON, one-click copyable from Admin UI):
  ```json
  {
    "mcpServers": {
      "gemini-app": {
        "type": "http",
        "url": "http://127.0.0.1:18989/mcp",
        "headers": {
          "Authorization": "Bearer ${GEMINI_GATEWAY_KEY}"
        }
      }
    }
  }
  ```
  - **VS Code (`.vscode/mcp.json`):** use top-level `"servers"` instead of `"mcpServers"` with `"type": "http"`.
  - **Codex CLI (`~/.codex/config.toml`):** use `[mcp_servers.gemini_app]` with `url = "http://127.0.0.1:18989/mcp"` and `bearer_token_env_var = "GEMINI_GATEWAY_KEY"`.
  - **stdio-only MCP clients (e.g. Claude Desktop):** invoke your local `node /path/to/gemini-app2api/bin/gemini-gateway mcp` with `GEMINI_GATEWAY_URL` + `GEMINI_GATEWAY_API_KEY`, or use standalone [`extensions/mcp`](extensions/mcp/README.md).
- **OpenAI Codex CLI (`~/.codex/config.toml`)** — native `/v1/responses` + namespace tools:
  ```toml
  model = "gemini-helium" # or "gemini-neon"
  model_provider = "gemini_app2api"
  model_reasoning_summary = "none"
  web_search = "disabled"

  [model_providers.gemini_app2api]
  name = "Gemini App2API"
  base_url = "http://127.0.0.1:18989/v1"
  env_key = "GEMINI_GATEWAY_KEY"
  wire_api = "responses"
  ```
- **Cline / Roo Code:** API Provider `OpenAI Compatible`, Base URL `http://127.0.0.1:18989/v1`, Model `gemini-helium` or `gemini-neon`.
- **Cursor:** Settings → Models → add `gemini-neon` / `gemini-helium` → Override OpenAI Base URL (HTTPS tunnel required if Cursor's cloud relay is active).
- **Cherry Studio / Open WebUI / SDKs:** OpenAI provider with `http://127.0.0.1:18989/v1`; see [`examples/client.mjs`](examples/client.mjs) and [`examples/client.py`](examples/client.py).

</details>

---

<a id="quota-consumption"></a>
## Models & Quota

| Model | Role | Native Mode | Advisory `context_window` |
|---|---|---:|---|
| **`gemini-neon`** | Gemini 4 Neon flagship Pro reasoning & coding (`gemini-argon` aliases here) | `PRO` (`3`) | `256,000` |
| **`gemini-carbon`** | Gemini 4 Carbon (Gemini app mode 8); available on eligible Google AI Pro and Ultra accounts (excluded on Free and Plus; actual access is account-dependent). The `256,000` value is the same advisory value as Neon (same app path) and has not been needle-tested for Carbon | `ULTRA` (`8`) | `256,000` |
| **`gemini-helium`** | FAST (legacy ID: `gemini-hydrogen`) | `FAST` (`1`) | `256,000` |
| **`gemini-auto`** | Dynamic routing (first-class on Gateway `/v1/*` and all extensions; Free-tier default; legacy `gemini-helium-low` and `gemini-flash-lite` silently alias here). Runs in zero-history temporary chat with `1014` prefix-cache continuation; supports `native_search`; **no thinking control** (no thinking level sent for plain chat). | `Auto` | `128,000` |

**Free-tier accounts** use `gemini-auto` across the gateway and every extension (zero saved history, `1014` prefix cache, no thinking effort control; legacy `gemini-helium-low` and `gemini-flash-lite` silently alias to `gemini-auto`). Extensions automatically resolve Free-tier requests to `gemini-auto`, and the gateway pool never routes explicit `gemini-neon`, `gemini-carbon`, or `gemini-helium` chat requests to confirmed Free accounts (returning `400 MODEL_REQUIRES_PAID_PLAN` when no paid account is in the pool).

Empirical `GetUsageInfo` observations on Gemini AI Pro accounts (`neon_pro_policy`; not official Google SLA figures):

| Workload | `gemini-helium` | `gemini-neon` | Neon Multiple |
|---|---|---|---:|
| Massive code review + rewrite (`thinking=2`) | `~0.12%` weekly (`~76s`) | `~0.25%` weekly (`~198s`) | `~2.0×` |
| Multi-tool agent `tool_call` step (`thinking=2`) | `~0.024%` weekly (`~8s`) | `~0.037%` weekly (`~14s`) | `~1.56×` |
| Standard ~14 KB plan (`thinking=0`) | `~0.017%` weekly (`~28s`) | `~0.086%` weekly (`~36s`) | `~5.1×` |
| Est. 5-hour single-account capacity | `~40` rewrites / `~210` tool steps | `~20` rewrites / `~135` tool steps | — |


---

## Why Gemini App2API?

<p align="center">
  <img src="docs/assets/mgga.jpg" alt="MGGA — GigaChad Gemini Model vs Derpy Consumer App Harness" width="320" />
  <br />
  <sub><strong>MGGA — Make Gemini Great Again:</strong> Free frontier Gemini models from a consumer chat harness into real engineering tools.</sub>
</p>

| Dimension | **Gemini App2API** | Web / Cookie Scrapers | Desktop Injection / MITM |
|---|---|---|---|
| **Transport** | Pure Node.js native HTTP/2 (`ProcessQuery`) + parallel image uploads | Fragile DOM / browser cookies | Binary hooks / local MITM |
| **Auth & Pool** | Standard Google OAuth (`0600` local state), multi-account failover & quota bars | Frequent cookie expiry / CAPTCHA | Single active desktop GUI |
| **Agent Safety** | Schema-validated tools (256 declarations), hallucinated tool-result suppression, `incomplete: true` contract | Unvalidated regex / broken loops | Consumer UI limits |
| **Footprint** | Node.js `>= 22`, **`0` production npm dependencies** | Playwright / Python stacks | OS & binary version locked |

**Highlights:**
- **Resilient HTTP/2 & Proxy Support:** `15s` HTTP/2 `PING` + TCP keepalives, zero-dependency `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` `CONNECT` tunneling, retryable `503 SERVER_SHUTDOWN` restarts, and bounded automatic recovery.
- **Built for Long E2E & Agent Loops:** Up to `256` caller tool declarations (`512 KiB` / `16,384` nodes), structured outputs (`json_schema` / `json_object`), opt-in `native_search` citations, native multimedia generation (`POST /v1/images/generations`, `POST /v1/music/generations`, `POST /v1/videos/generations` for MP4/GIF & I2V, MCP `gemini_generate_*`, CLI `image`/`music`/`video`), and parallel HTTP/2 multimodal uploads for PNG/JPEG/WebP/GIF, audio, video, and native PDF (`256` attachments / `20 MiB` per file + per-account in-memory `blobId` caching).
- **Zero-Dependency Security & Trilingual Console:** `0700`/`0600` private state, `scrypt` admin auth, SHA-256 key vault, CSRF/Origin guards, one-click `POST /mcp` toggle & quick-connect snippets, and live per-account × per-model telemetry (`English` / `繁體中文` / `简体中文`, zero prompt logging).

![Gemini App2API Operations Console — Dark Theme (synthetic demo data)](docs/assets/admin-v2-demo-dark-desktop.png)

<details>
<summary><strong>More Console Screenshots (Light Theme &amp; Mobile 繁體中文)</strong></summary>

| Light Theme — Account Inspector | Mobile — Traditional Chinese (`繁體中文`) |
|---|---|
| ![Light theme](docs/assets/admin-v2-demo-light-desktop.png) | ![Mobile console](docs/assets/admin-v2-demo-zh-hk-mobile.png) |

</details>

---

## Documentation

| Document | Contents |
|---|---|
| [Antigravity Plugin (`extensions/antigravity/README.md`)](extensions/antigravity/README.md) | Standalone `agy-gemini-app` plugin for Antigravity App, IDE, and `agy` CLI (interactive MCP App panel, Tool Routing switches, `gemini-app-worker`) |
| [Pi Extension (`extensions/pi/README.md`)](extensions/pi/README.md) | Standalone `pi-gemini-app` plugin for Pi Coding Agent & GooeyPi |
| [OpenClaw Plugin (`extensions/openclaw/README.md`)](extensions/openclaw/README.md) | Standalone `openclaw-gemini-app` provider plugin for OpenClaw & ClawHub |
| [OpenCode Plugin (`extensions/opencode/README.md`)](extensions/opencode/README.md) | Standalone `opencode-gemini-app` native provider plugin for OpenCode (Bun & Node) |
| [MCP Server (`extensions/mcp/README.md`)](extensions/mcp/README.md) | Standalone stdio MCP server (`ask_gemini`, `gemini_search`, `gemini_generate_image`, `gemini_quota`, `gemini_account` MCP App UI) |
| [Standalone CLI (`extensions/cli/README.md`)](extensions/cli/README.md) | Non-interactive Unix CLI (`gemini-app-cli`) with `--schema`, `-f`/`-i`, `search`, `image`, and `--tools readonly` + bundled [SKILL.md](extensions/cli/SKILL.md) |
| [Custom OAuth Client (`docs/CUSTOM_OAUTH_CLIENT.md`)](docs/CUSTOM_OAUTH_CLIENT.md) | Accounts Google restricts to one OAuth client (`403 Account Restricted`), the client type that must match, and how to read the desktop client credentials |
| [API Support (`docs/API_SUPPORT.md`)](docs/API_SUPPORT.md) | Endpoints, tools, structured outputs, images, `native_search`, error codes |
| [Operations (`docs/OPERATIONS.md`)](docs/OPERATIONS.md) | `.env` config, Docker Compose, TLS reverse proxy, `launchd`, troubleshooting |
| [Completion Contract (`docs/COMPLETION_CONTRACT.md`)](docs/COMPLETION_CONTRACT.md) | Partial-output preservation, zero-output `GENERATION_FAILED`, agent loop safety |
| [Account Lifecycle (`docs/ACCOUNT_LIFECYCLE.md`)](docs/ACCOUNT_LIFECYCLE.md) · [Limits (`docs/LOCKS_AND_LIMITS.md`)](docs/LOCKS_AND_LIMITS.md) | OAuth, ToS consent, quota telemetry, concurrency & payload bounds |
| [Testing (`docs/CURRENT_CONTRACT_TESTS.md`)](docs/CURRENT_CONTRACT_TESTS.md) · [Security (`SECURITY.md`)](SECURITY.md) · [Changelog (`CHANGELOG.md`)](CHANGELOG.md) | Offline E2E suites, security model, release history |

---

<div align="center">

[MIT License](LICENSE) · [Disclaimer](DISCLAIMER.md) · [Security Policy](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Sponsor](https://github.com/sponsors/ShawTim)

<sub>Unofficial self-hosted interoperability software. No Google binaries, credentials, tokens, accounts, or quota are distributed. Sponsorships are strictly voluntary donations to support open-source maintenance; all features remain free with no paywall or commercial SLA.</sub>

</div>
