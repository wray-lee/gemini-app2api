<div align="center">

<img src="extensions/antigravity/assets/logo.png" alt="Gemini App2API" width="120" />

# Gemini App2API

**1 Google Gemini subscription → 4-protocol coding gateway & all-in-one multimodal generation hub (Image · Music · Video · PDF).**

Self-hosted **4-protocol Node.js gateway** (`/v1/*`, `/v1/messages`, `/v1beta/models/*`, `/mcp`) + **6 zero-server native plugins/CLI** over direct Google OAuth HTTP/2. Zero runtime dependencies, verified Gemini 4 model attribution (`gemini-neon`, `gemini-carbon`, `gemini-helium`, `gemini-auto`), multi-account failover, `1014` RAM prefix cache, and native **Nano Banana** image gen/edit, **Lyria 3.5** music, **Veo** MP4/GIF video & image-to-video, and parallel PDF/audio/video reading.

[![Live Interactive Demo](https://img.shields.io/badge/Live%20Demo-Admin%20V2%20Console-0A84FF?style=for-the-badge)](https://shawtim.github.io/gemini-app2api/)
[![CI](https://github.com/ShawTim/gemini-app2api/actions/workflows/ci.yml/badge.svg)](https://github.com/ShawTim/gemini-app2api/actions/workflows/ci.yml)
[![GitHub Stars](https://img.shields.io/github/stars/ShawTim/gemini-app2api?style=social)](https://github.com/ShawTim/gemini-app2api)
![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-339933?logo=nodedotjs&logoColor=white)
![Zero Runtime Dependencies](https://img.shields.io/badge/runtime%20dependencies-0-0A84FF)
[![License: MIT](https://img.shields.io/badge/license-MIT-64748B)](LICENSE)
[![Sponsor on GitHub](https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-EA4AAA?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/ShawTim)

**English** · [繁體中文](README.zh.md) · [简体中文](README.zh-CN.md) · [**Live Demo**](https://shawtim.github.io/gemini-app2api/) · [Quick Start](#quick-start) · [Multimodal Hub](#multimodal-hub) · [Connect Client](#connect-your-client) · [Account Privacy](#account-privacy) · [Models & Quota](#quota-consumption) · [API Reference](docs/API_SUPPORT.md) · [Operations](docs/OPERATIONS.md)

</div>

[![Gemini App2API Operations Console — Dark Theme (Click to open Live Interactive Demo)](docs/assets/admin-v2-demo-dark-desktop.png)](https://shawtim.github.io/gemini-app2api/)

<p align="center">
  <a href="https://shawtim.github.io/gemini-app2api/"><strong>Open Live Interactive Admin V2 Demo (no install, 100% client-side synthetic data) ↗</strong></a>
</p>

> [!IMPORTANT]
> **Unofficial interoperability research project — personal self-hosted use on dedicated Google accounts.** Not affiliated with or endorsed by Google; no credentials, tokens, or Google binaries are distributed. Explicit models (`gemini-neon`, `gemini-carbon`, `gemini-helium`), Veo video, and opt-in YouTube require **Gemini History ON** and enable request-triggered upstream auto-delete by default (zero disk prompt storage). Read [DISCLAIMER.md](DISCLAIMER.md) and the [Account Privacy Checklist](#account-privacy) before signing in.

---

<a id="quick-start"></a>
## Quick Start (60 Seconds)

### Option 1 — Instant 4-Protocol Multi-Account Gateway (`npx` or Docker)

```bash
# Node.js >= 22 (zero runtime deps, no git clone)
npx -y gemini-app2api
# Then open http://127.0.0.1:18989/admin/ -> Accounts -> + Google sign-in -> API keys -> Create key
```

Point any of your coding agents or SDKs at the **same** local gateway (`http://127.0.0.1:18989`) using one API key:

```sh
# 1) Claude Code (Anthropic /v1/messages — omit /v1 in ANTHROPIC_BASE_URL)
ANTHROPIC_BASE_URL="http://127.0.0.1:18989" ANTHROPIC_AUTH_TOKEN="$GEMINI_GATEWAY_KEY" \
  ANTHROPIC_MODEL="gemini-neon" ANTHROPIC_DEFAULT_FAST_MODEL="gemini-helium" claude

# 2) Official Google Gemini CLI (/v1beta/models/* — omit /v1 and /v1beta)
GOOGLE_GEMINI_BASE_URL="http://127.0.0.1:18989" GEMINI_API_KEY="$GEMINI_GATEWAY_KEY" \
  gemini -m gemini-neon

# 3) OpenAI / Codex CLI / Cursor / Cline (/v1/chat/completions & /v1/responses)
curl -fsS http://127.0.0.1:18989/v1/chat/completions \
  -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" -H "Content-Type: application/json" \
  -d '{"model":"gemini-neon","messages":[{"role":"user","content":"Hello!"}]}'
```

### Option 2 — Multimodal MCP Sidecar (No Server Needed)

Already happy with Claude Code, Codex, Cursor, or Antigravity as your main coder? Add **Nano Banana** image gen/edit, **Lyria 3.5** music, **Veo** MP4/GIF video & I2V, Google Search, and native PDF/media reading via your existing Gemini subscription in one command:

```sh
# Sign in once, then attach to Claude Code (or any stdio MCP client)
npx -y mcp-gemini-app login
claude mcp add gemini-app -- npx -y mcp-gemini-app
```

### Path A — Standalone Native Plugins, MCP & CLI (No Server Required)

<a id="antigravity-plugin"></a><a id="pi-extension"></a><a id="openclaw-plugin"></a><a id="cli-package"></a>

| Host | Install / Run | Sign In & Key Commands | Links & Guide |
|---|---|---|---|
| **Antigravity (`agy-gemini-app`)** | `agy plugin install https://github.com/ShawTim/gemini-app2api/tree/main/extensions/antigravity` *(local: `agy plugin install ./extensions/antigravity`)* | One-click **Sign in with Google** in **Gemini App Bridge** panel · Tool Routing & **Worker Subagent (`ask_gemini`)** toggles · One-click Gateway Mode routing | [Guide](extensions/antigravity/README.md) · [MCP Runtime](extensions/mcp/README.md) |
| **Pi / GooeyPi** | `pi install npm:pi-gemini-app` | `/login gemini-app` · `/gemini-quota` | [npm](https://www.npmjs.com/package/pi-gemini-app) · [Pi Packages](https://pi.dev/packages/pi-gemini-app?name=pi-gemini-app) · [Guide](extensions/pi/README.md) |
| **OpenClaw** | `openclaw plugins install openclaw-gemini-app` *(or `npm:openclaw-gemini-app`)* | `openclaw models auth login --provider gemini-app` · `/usage` | [npm](https://www.npmjs.com/package/openclaw-gemini-app) · [ClawHub](https://clawhub.ai/shawtim/plugins/openclaw-gemini-app) · [Guide](extensions/openclaw/README.md) |
| **OpenCode & Magpie** | OpenCode V2: `opencode plugin add opencode-gemini-app` · Magpie: `magpie plugin add opencode-gemini-app` | OpenCode: `/connect` (`gemini-app`) · Magpie: `magpie plugin login gemini-app` or UI Sign in | [npm](https://www.npmjs.com/package/opencode-gemini-app) · [Magpie](https://usemagpie.ai/p/opencode-gemini-app) · [Guide](extensions/opencode/README.md) |
| **Standalone MCP & Local Proxy** | MCP (stdio): `npx -y mcp-gemini-app` · Local OpenAI proxy (no `git clone`): `npx -y mcp-gemini-app proxy` | `npx -y mcp-gemini-app login` · `quota` · trilingual MCP App UI (`gemini_account`) · `gemini_generate_{image,music,video}` | [npm](https://www.npmjs.com/package/mcp-gemini-app) · [Guide](extensions/mcp/README.md) |
| **Standalone CLI** | `npm i -g gemini-app-cli` *(or `npx -y gemini-app-cli ask "..."`)* | `gemini-app login` · `ask` · `search` · `image` · `music` · `video` · `--schema` · `--tools readonly` | [npm](https://www.npmjs.com/package/gemini-app-cli) · [Guide](extensions/cli/README.md) · [SKILL](extensions/cli/SKILL.md) |

All 6 standalone extensions run over direct single-account Google OAuth HTTP/2 with zero external runtime dependencies (`15s` PING keepalives, `HTTPS_PROXY` support, 256 tools, parallel multimodal image & PDF uploads, automatic Free-tier `gemini-auto` routing). `npx -y mcp-gemini-app proxy` also spins up an instant single-account loopback OpenAI endpoint without cloning the repository.

### Path B — Docker & Source Deployment (Multi-Account Gateway)

**Docker (Pre-built GHCR image — `linux/amd64` & `linux/arm64`, no `git clone`):**

```bash
read -r -s -p 'Admin password (>= 12 chars): ' GATEWAY_ADMIN_PASSWORD; echo
export GATEWAY_ADMIN_PASSWORD
docker run -d --name gemini-app2api --init --restart unless-stopped \
  -p 127.0.0.1:18989:18989 -p 127.0.0.1:18765:18765 \
  -v gemini-gateway-state:/data \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,noexec,nosuid,size=16m \
  -e GATEWAY_HOST=0.0.0.0 -e GATEWAY_CALLBACK_HOST=0.0.0.0 -e GATEWAY_ALLOW_REMOTE=1 \
  -e GATEWAY_PUBLIC_ORIGIN=http://127.0.0.1:18989 -e GATEWAY_ADMIN_PASSWORD \
  ghcr.io/shawtim/gemini-app2api:latest
```

<details>
<summary><strong>Or install globally / build from source (Node.js / Docker Compose)</strong></summary>

```bash
# Global npm install
npm i -g gemini-app2api && gemini-app2api

# Or build from source
git clone https://github.com/ShawTim/gemini-app2api.git && cd gemini-app2api
npm ci --omit=dev --ignore-scripts
npm start
```

Or with Docker Compose:

```bash
git clone https://github.com/ShawTim/gemini-app2api.git && cd gemini-app2api
read -r -s -p 'Admin password (>= 12 chars): ' GATEWAY_ADMIN_PASSWORD; echo
export GATEWAY_ADMIN_PASSWORD && docker compose up -d --build
```

See [Operations Guide](docs/OPERATIONS.md#docker--linux-loopback-publishing--linux-docker-本機發佈) for custom ports, TLS reverse proxies, and SSH tunneling.

</details>

<a id="account-privacy"></a>
<details>
<summary><strong>Account Privacy &amp; Upstream Retention Checklist (Read Before Signing In)</strong></summary>

- **Local Gateway & extensions:** Zero prompt/reply storage on disk. Multi-turn continuation uses a **RAM-only prefix cache** (`60m` idle / `3h` max-age by default, configurable via `GEMINI_PREFIX_CACHE_*_MINUTES`) storing opaque continuation handles only.
- **Google upstream retention:** `gemini-auto`, Search, Image, and Music run in zero-history temporary chat (with `1014` continuation prefix caching on `gemini-auto`). Explicit models (**`gemini-neon` (default), `gemini-carbon`, `gemini-helium`**), Veo **Video/GIF generation**, and opt-in **YouTube analysis** require **Gemini History ON** and run as non-temporary chats (Veo and YouTube run best-effort `DeleteConversation` cleanup automatically, though cleanup failure can still leave a turn in Gemini History; API keys do **not** isolate users sharing an account, and neither `store: false` nor disabling prefix cache changes Google’s retention).
- **Request-triggered auto-delete (default ON):** Attempts best-effort upstream deletion of retired/evicted, uncached, failed, or aborted explicit-model conversations on incoming requests or turn completions — with **no independent background cleanup scheduler or daemon** (failed/dropped cleanups can still leave a turn in Gemini History). Toggle in **Admin Settings** or disable via `GATEWAY_AUTO_DELETE_CONVERSATIONS=0` (gateway) / `GEMINI_AUTO_DELETE_CONVERSATIONS=0` (extensions).
- **Human-only Clear ALL Conversations:** Manually wipe all saved Gemini conversations on an account via **Admin Panel → Accounts**, the **MCP App** panel (`gemini_account`), `gemini-app conversations clear-all`, `mcp-gemini-app conversations clear-all`, or `/gemini-clear-chats` in Pi/OpenClaw — never exposed to LLM-callable tools.

Check **every account** in your pool (including failover accounts):

1. **Keep History ON & set auto-delete:** Explicit models fail if History is off. Keep it on (toggle with explicit confirmation in Admin Panel or MCP App, or manage it + Google’s native **auto-delete** at [Google Gemini Activity](https://myactivity.google.com/product/gemini); no automatic/background changes; [Google retention notice](https://support.google.com/gemini/answer/13278892?hl=en)).
2. **Turn off Memory & personal instructions:** Turn off **Memory** (1-click in Admin Panel / MCP App, or under **Settings → [Personal Intelligence](https://support.google.com/gemini/answer/16598625?hl=en)**) and disable personal **Instructions for Gemini** you don’t want on API calls.
3. **Disconnect personal apps:** Remove Gmail, Drive, Calendar, and Photos under **Customize → Connectors** ([guide](https://support.google.com/gemini/answer/13695044?hl=en)); enable `native_youtube` only for trusted callers.

Keep secrets out of prompts, keep Admin private, and disable `/mcp` if unused. Note: `native_search: true` always runs on `gemini-auto`. See [Security](SECURITY.md).

</details>

---

<a id="multimodal-hub"></a>
## All-in-One Multimodal Generation & Reading Hub

Unlike text-only API proxies, **Gemini App2API** turns your Gemini subscription into a unified **multimodal creation & analysis hub** accessible via REST API, MCP tools, or Unix CLI — with zero extra API keys or dependencies:

| Capability | Upstream Engine | Gateway REST API | MCP Tool | Standalone CLI |
|---|---|---|---|---|
| **Image Generation & Editing** | **Nano Banana** *(zero-history temp chat)* | `POST /v1/images/generations` | `gemini_generate_image` | `gemini-app image` |
| **Music Generation** | **Lyria 3.5** *(MP3 / MP4, temp chat)* | `POST /v1/music/generations` | `gemini_generate_music` | `gemini-app music` |
| **Video & Image-to-Video** | **Veo** *(16:9 / 9:16 MP4 & GIF; auto-cleanup)* | `POST /v1/videos/generations` | `gemini_generate_video` | `gemini-app video` |
| **Native Media Reading** | Parallel HTTP/2 *(`256` files / `20 MiB` ea)* | `/v1/*`, `/v1/messages`, `/v1beta` | `ask_gemini` | `-i` · `--pdf` · `-f` |
| **Web Search & YouTube** | Google Search + opt-in YouTube summary | `native_search: true` / `googleSearch` | `gemini_search` · `gemini_youtube` | `gemini-app search` |

```sh
# Generate an image (Nano Banana), song (Lyria 3.5), or video (Veo) from the same local gateway
curl -fsS http://127.0.0.1:18989/v1/images/generations -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" -H "Content-Type: application/json" -d '{"prompt":"Minimalist isometric server rack at dusk"}'
curl -fsS http://127.0.0.1:18989/v1/music/generations  -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" -H "Content-Type: application/json" -d '{"prompt":"Warm lo-fi synth beat for late-night coding"}'
curl -fsS http://127.0.0.1:18989/v1/videos/generations -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" -H "Content-Type: application/json" -d '{"prompt":"Slow drone pan over a misty mountain ridge","aspect_ratio":"16:9"}'
```

---

<a id="connect-your-client"></a>
## Connect Your Client

One gateway client API key powers **all 4 native protocols** over the same multi-account pool, sticky sessions, and `1014` RAM prefix cache:

| Setting | Value |
|---|---|
| **OpenAI (`/v1/chat/completions` & `/v1/responses`)** | `http://127.0.0.1:18989/v1` *(Codex CLI, Cursor, Cline, Kilo Code, Copilot BYOK, OpenAI SDKs)* |
| **Anthropic (`/v1/messages` & `count_tokens`)** | `http://127.0.0.1:18989` *(without `/v1` — Claude Code via `ANTHROPIC_BASE_URL`, Anthropic SDKs, CC Switch)* |
| **Google Gemini (`/v1beta/models/*`)** | `http://127.0.0.1:18989` *(without `/v1` or `/v1beta` — official `gemini` CLI via `GOOGLE_GEMINI_BASE_URL`, `@google/genai` & `google-genai` SDKs)* |
| **Streamable HTTP MCP (`/mcp`)** | `http://127.0.0.1:18989/mcp` *(toggleable in Admin **Settings**; stdio bridge via `bin/gemini-gateway mcp`)* |
| **API Key** | Client key from **API keys** *(authenticates `Authorization: Bearer` across all 4 protocols, `x-api-key` on `/v1/messages*`, and `x-goog-api-key` or `?key=` on `/v1beta/models/*`)* |
| **Models** | `gemini-neon` *(flagship Pro; `gemini-argon` aliases here)*, `gemini-carbon` *(Gemini 4 Carbon; eligible Google AI Pro / Ultra accounts)*, `gemini-helium` *(fast; legacy `gemini-hydrogen` aliases here)*, `gemini-auto` *(dynamic routing, zero saved history + `1014` prefix cache — Free-tier default; legacy `gemini-helium-low` and `gemini-flash-lite` silently alias here)*. Route-scoped aliases: `claude-*opus*`/`claude-*sonnet*` → `gemini-neon` & `claude-*haiku*` → `gemini-helium` on `/v1/messages*`; `gemini-*pro*` → `gemini-neon`, `gemini-*flash-lite*` → `gemini-auto`, & `gemini-*flash*` → `gemini-helium` on `/v1beta/models/*` ([reference mapping](docs/API_SUPPORT.md#reference-model-mapping-and-downstream-catalog-boundary)) |
| **Endpoints** | `GET /v1/models` · `POST /v1/chat/completions` · `POST /v1/responses` · `POST /v1/messages` · `POST /v1/messages/count_tokens` · `GET /v1beta/models` · `POST /v1beta/models/{model}:{generateContent,streamGenerateContent,countTokens}` · `POST /v1/{images,music,videos}/generations` · `POST /mcp` ([full contract](docs/API_SUPPORT.md)) |

<details>
<summary><strong>More Client Recipes — Codex CLI, Streamable HTTP MCP (Claude Code / Cursor / Windsurf / VS Code), `@google/genai` SDK, Hermes Agent, VS Code Copilot BYOK, Cline / Kilo Code, CC Switch / New API / Sub2API, Cherry Studio</strong></summary>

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
- **MCP Clients (Streamable HTTP — Claude Code, Cursor, Windsurf, Cline)** — exposes `ask_gemini`, `gemini_search`, `gemini_generate_image`, `gemini_generate_music`, `gemini_generate_video`, and `gemini_quota` backed by your gateway's multi-account pool:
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
  - **VS Code (`.vscode/mcp.json`):** use top-level `"servers"` instead of `"mcpServers"`, `"type": "http"`, and `"Authorization": "Bearer ${env:GEMINI_GATEWAY_KEY}"`.
  - **Codex CLI (`~/.codex/config.toml`):** use `[mcp_servers.gemini_app]` with `url = "http://127.0.0.1:18989/mcp"` and `bearer_token_env_var = "GEMINI_GATEWAY_KEY"`.
  - **stdio-only MCP clients (e.g. Claude Desktop):** invoke `npx -y mcp-gemini-app` (standalone, zero server) or `node /path/to/gemini-app2api/bin/gemini-gateway mcp` with `GEMINI_GATEWAY_URL` + `GEMINI_GATEWAY_API_KEY`.
- **Google `@google/genai` & Python `google-genai` SDKs (`/v1beta/models/*`):**
  - Node.js: `new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, httpOptions: { baseUrl: "http://127.0.0.1:18989" } })`
  - Python: `genai.Client(api_key=..., http_options={"base_url": "http://127.0.0.1:18989"})`
- **Hermes Agent:** Run `hermes model` → **Custom endpoint** (OpenAI-compatible), enter Base URL `http://127.0.0.1:18989/v1`, your API key, and model `gemini-neon` / `gemini-helium` / `gemini-auto`; optionally attach MCP for Veo/Lyria/Nano Banana.
- **VS Code Copilot Chat BYOK (`Chat: Manage Language Models` → OpenAI-Compatible):**
  - *Multi-account Gateway:* Base URL `http://127.0.0.1:18989/v1`, Bearer key from **Admin → API keys**.
  - *Single-account zero-clone proxy (`npx -y mcp-gemini-app proxy`):* default Base URL `http://127.0.0.1:49690/v1`, using the Direct Bridge bearer key printed by `proxy`.
  - Add `gemini-neon`, `gemini-helium`, or `gemini-auto` with **Tool Calling** and **Vision** enabled.
- **Cline / Kilo Code / Cursor / Cherry Studio / Open WebUI / OpenAI SDKs:** OpenAI-compatible provider with Base URL `http://127.0.0.1:18989/v1` and models `gemini-neon`, `gemini-carbon`, `gemini-helium`, `gemini-auto` (Cursor cloud relay requires HTTPS). See [`examples/client.mjs`](examples/client.mjs) and [`examples/client.py`](examples/client.py).
- **Upstream Relay Hubs (CC Switch, New API, Sub2API):** Drop in as an **Anthropic Messages** provider (`http://127.0.0.1:18989` without `/v1`), **Google Gemini (`/v1beta`)** provider (`http://127.0.0.1:18989` without `/v1beta`), or **OpenAI-compatible** upstream channel (use a Docker/LAN reachable host rather than `127.0.0.1` across separate containers).

</details>

---

<a id="quota-consumption"></a>
## Models & Quota

| Model | Role | Native Mode | Advisory `context_window` |
|---|---|---:|---|
| **`gemini-neon`** | Gemini 4 Neon flagship Pro reasoning & coding (`gemini-argon` aliases here) | `PRO` (`3`) | `256,000` |
| **`gemini-carbon`** | Gemini 4 Carbon (Gemini app mode 8); available on eligible Google AI Pro and Ultra accounts (excluded on Free and Plus; actual access is account-dependent). `256,000` is the same advisory value as Neon and has not been needle-tested for Carbon | `ULTRA` (`8`) | `256,000` |
| **`gemini-helium`** | FAST (legacy ID: `gemini-hydrogen`) | `FAST` (`1`) | `256,000` |
| **`gemini-auto`** | Dynamic routing (first-class on Gateway `/v1/*` and all extensions; Free-tier default; legacy `gemini-helium-low` and `gemini-flash-lite` silently alias here). Zero-history temporary chat + `1014` prefix-cache continuation; supports `native_search`; **no thinking control**. | `Auto` | `128,000` *(extensions; gateway `/v1/models` omits field)* |

**Free-tier accounts** automatically resolve to `gemini-auto` across all extensions, and the gateway pool never routes explicit `gemini-neon`, `gemini-carbon`, or `gemini-helium` chat requests to confirmed Free accounts (`400 MODEL_REQUIRES_PAID_PLAN` when no paid account is available).

Empirical `GetUsageInfo` observations on Gemini AI Pro accounts (`neon_pro_policy`; not official Google SLA figures):

| Workload | `gemini-helium` | `gemini-neon` | Neon Multiple |
|---|---|---|---:|
| Massive code review + rewrite (`thinking=2`) | `~0.12%` weekly (`~76s`) | `~0.25%` weekly (`~198s`) | `~2.0×` |
| Multi-tool agent `tool_call` step (`thinking=2`) | `~0.024%` weekly (`~8s`) | `~0.037%` weekly (`~14s`) | `~1.56×` |
| Standard ~14 KB plan (`thinking=0`) | `~0.017%` weekly (`~28s`) | `~0.086%` weekly (`~36s`) | `~5.1×` |
| Est. 5-hour single-account capacity | `~40` rewrites / `~210` tool steps | `~20` rewrites / `~135` tool steps | — |


---

## How It Compares & Fits In

<p align="center">
  <img src="docs/assets/mgga.jpg" alt="MGGA — GigaChad Gemini Model vs Derpy Consumer App Harness" width="320" />
  <br />
  <sub><strong>MGGA — Make Gemini Great Again:</strong> Free frontier Gemini models from a consumer chat harness into real engineering tools.</sub>
</p>

| Tool / Approach | Primary Role | How Gemini App2API Differs or Complements It |
|---|---|---|
| **Gemini App2API** *(this project)* | Direct Gemini App HTTP/2 (`ProcessQuery`) gateway + 6 standalone plugins/CLI | **4 protocols** (`/v1/*`, `/v1/messages`, `/v1beta`, `/mcp`), **0 runtime deps**, fail-closed model attribution, `1014` RAM prefix cache, and native **Nano Banana + Lyria 3.5 + Veo MP4/GIF + parallel PDF/media** |
| **CLIProxyAPI / Cloud Code proxies** | Multi-provider CLI/IDE OAuth relays | Different upstream & model family: Cloud Code/IDE OAuth focuses on text/code; Gemini App2API targets consumer **Gemini App** tiers & native multimedia (Veo/Lyria/Nano Banana) |
| **New API / Sub2API / CC Switch** | Central API hubs & billing/profile switchers | **Complementary:** plug Gemini App2API in as an OpenAI, Anthropic (`/v1/messages`), or Gemini (`/v1beta`) upstream channel behind your existing hub |
| **LiteLLM / claude-code-router** | Multi-vendor API-key routers | Built for pay-per-token API keys; Gemini App2API uses direct consumer Gemini OAuth and also ships zero-server in-process plugins (`Pi`, `OpenClaw`, `OpenCode/Magpie`, `Antigravity`, `MCP`, `CLI`) |
| **Web / Cookie Scrapers** | Browser-session / Playwright wrappers | Requires cookie renewal / browser runtimes and varies on tool/downgrade checks; Gemini App2API uses pure Node.js HTTP/2 OAuth (`0600` local state) with verified model attribution |

**Engineering Highlights:**
- **Resilient HTTP/2 & Proxy Support:** `15s` HTTP/2 `PING` + TCP keepalives, zero-dependency `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` `CONNECT` tunneling, retryable `503 SERVER_SHUTDOWN` restarts, and bounded automatic recovery.
- **Built for Long E2E & Agent Loops:** Up to `256` caller tool declarations (`512 KiB` / `16,384` nodes), structured outputs (`json_schema` / `json_object`), opt-in `native_search` citations, native multimedia generation (`/v1/{images,music,videos}/generations`, MCP `gemini_generate_*`, CLI `image`/`music`/`video`), and parallel HTTP/2 multimodal uploads (`256` attachments / `20 MiB` per file + per-account in-memory `blobId` caching).
- **Zero-Dependency Security & Trilingual Console:** `0700`/`0600` private state, `scrypt` admin auth, SHA-256 key vault, CSRF/Origin guards, one-click `POST /mcp` toggle, one-click redacted bug-report bundle, Request Explorer with prefix-cache/protocol/status filtering, and live per-account × per-model telemetry with local-timezone reset countdowns (`English` / `繁體中文` / `简体中文`, zero prompt logging).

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
| [OpenCode & Magpie Plugin (`extensions/opencode/README.md`)](extensions/opencode/README.md) | Standalone `opencode-gemini-app` native provider plugin for OpenCode V2/V1 & Magpie |
| [MCP Server (`extensions/mcp/README.md`)](extensions/mcp/README.md) | Standalone stdio MCP server + `proxy` bridge (`ask_gemini`, `gemini_search`, `gemini_generate_{image,music,video}`, `gemini_quota`, `gemini_account` MCP App UI) |
| [Standalone CLI (`extensions/cli/README.md`)](extensions/cli/README.md) | Non-interactive Unix CLI (`gemini-app-cli`) with `--schema`, `-f`/`-i`/`--pdf`, `search`, `image`, `music`, `video`, and `--tools readonly` + bundled [SKILL.md](extensions/cli/SKILL.md) |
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
