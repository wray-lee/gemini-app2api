<div align="center">

<img src="extensions/antigravity/assets/logo.png" alt="Gemini App2API" width="120" />

# Gemini App2API

**1 个 Google Gemini 订阅账户 → 四协议编码网关＋一站式多模态生成中心（生图 · 音乐 · 视频 · PDF）。**

自托管 **纯 Node.js 四协议网关**（`/v1/*`、`/v1/messages`、`/v1beta/models/*`、`/mcp`）＋ **6 个免服务器原生插件／CLI**，通过标准 Google OAuth 直连原生 HTTP/2。零运行时依赖、经校验的 Gemini 4 模型归因（`gemini-neon`、`gemini-carbon`、`gemini-helium`、`gemini-auto`）、多账户池化与自动容错、`1014` 纯内存前缀缓存，并内置 **Nano Banana** 生图／改图、**Lyria 3.5** 音乐、**Veo** MP4/GIF 视频及图生片与并发 PDF／音频／视频阅读。

[![在线交互演示](https://img.shields.io/badge/Live%20Demo-%E5%9C%A8%E7%BA%BF%E4%BA%A4%E4%BA%92%E7%AE%A1%E7%90%86%E5%8F%B0-0A84FF?style=for-the-badge)](https://shawtim.github.io/gemini-app2api/)
[![CI](https://github.com/ShawTim/gemini-app2api/actions/workflows/ci.yml/badge.svg)](https://github.com/ShawTim/gemini-app2api/actions/workflows/ci.yml)
[![GitHub Stars](https://img.shields.io/github/stars/ShawTim/gemini-app2api?style=social)](https://github.com/ShawTim/gemini-app2api)
![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-339933?logo=nodedotjs&logoColor=white)
![Zero Runtime Dependencies](https://img.shields.io/badge/runtime%20dependencies-0-0A84FF)
[![License: MIT](https://img.shields.io/badge/license-MIT-64748B)](LICENSE)
[![Sponsor on GitHub](https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-EA4AAA?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/ShawTim)

[English](README.md) · [繁體中文](README.zh.md) · **简体中文** · [**在线演示**](https://shawtim.github.io/gemini-app2api/) · [快速开始](#quick-start) · [多模态中心](#multimodal-hub) · [连接客户端](#connect-your-client) · [账户隐私](#account-privacy) · [模型与配额](#quota-consumption) · [API 参考](docs/API_SUPPORT.md) · [运维指南](docs/OPERATIONS.md)

</div>

[![Gemini App2API 运维管理台 —— 深色主题（点击打开在线交互演示）](docs/assets/admin-v2-demo-dark-desktop.png)](https://shawtim.github.io/gemini-app2api/)

<p align="center">
  <a href="https://shawtim.github.io/gemini-app2api/"><strong>立即体验在线交互版 Admin V2 管理台（免安装、100% 纯前端合成演示数据）↗</strong></a>
</p>

> [!IMPORTANT]
> **非官方互通性研究项目 —— 建议个人自建自用，并使用专用 Google 账户。** 与 Google 无任何关联或背书关系；本项目不分发任何凭据、Token 或 Google 二进制文件。明确指定模型（`gemini-neon`、`gemini-carbon`、`gemini-helium`）、Veo 视频及可选 YouTube 必须开启 **Gemini 历史记录**，且默认启用请求触发上游自动删除（本地磁盘零提示词存储）。登录前请先阅读 [DISCLAIMER.md](DISCLAIMER.md) 与[账户隐私核对表](#account-privacy)。

---

<a id="quick-start"></a>
## 60 秒快速开始

### 方式一 — 启动多账户四协议网关（`npx` 或 Docker）

```bash
# Node.js >= 22（零生产依赖、免 git clone）
npx -y gemini-app2api
# 浏览器打开 http://127.0.0.1:18989/admin/ -> 账户 -> + Google 登录 -> API 密钥 -> 创建密钥
```

用**同一把 API Key** 同时接入全部常用编码 Agent 与官方 SDK（`http://127.0.0.1:18989`）：

```sh
# 1) Claude Code（Anthropic /v1/messages —— ANTHROPIC_BASE_URL 切勿加 /v1）
ANTHROPIC_BASE_URL="http://127.0.0.1:18989" ANTHROPIC_AUTH_TOKEN="$GEMINI_GATEWAY_KEY" \
  ANTHROPIC_MODEL="gemini-neon" ANTHROPIC_DEFAULT_FAST_MODEL="gemini-helium" claude

# 2) 官方 Google Gemini CLI（/v1beta/models/* —— 切勿加 /v1 或 /v1beta）
GOOGLE_GEMINI_BASE_URL="http://127.0.0.1:18989" GEMINI_API_KEY="$GEMINI_GATEWAY_KEY" \
  gemini -m gemini-neon

# 3) OpenAI / Codex CLI / Cursor / Cline（/v1/chat/completions & /v1/responses）
curl -fsS http://127.0.0.1:18989/v1/chat/completions \
  -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" -H "Content-Type: application/json" \
  -d '{"model":"gemini-neon","messages":[{"role":"user","content":"你好！"}]}'
```

### 方式二 — 免服务器 MCP 多模态侧边工具（Sidecar）

已经习惯用 Claude Code、Codex、Cursor 或 Antigravity 写代码？一行命令即可为现有工具挂上 **Nano Banana** 生图／改图、**Lyria 3.5** 音乐、**Veo** MP4/GIF 视频及图生片、Google 搜索与原生 PDF／媒体阅读：

```sh
# 登录一次，再挂载到 Claude Code（或任意 stdio MCP 客户端）
npx -y mcp-gemini-app login
claude mcp add gemini-app -- npx -y mcp-gemini-app
```

### 路线 A — 独立原生插件、MCP 与 CLI（无需启动网关服务器）

<a id="antigravity-plugin"></a><a id="pi-extension"></a><a id="openclaw-plugin"></a><a id="cli-package"></a>

| 客户端 | 安装／运行命令 | 登录与常用命令 | 包链接与说明 |
|---|---|---|---|
| **Antigravity（`agy-gemini-app`）** | `agy plugin install https://github.com/ShawTim/gemini-app2api/tree/main/extensions/antigravity` *（本地：`agy plugin install ./extensions/antigravity`）* | **Gemini App Bridge** 面板一键 **Sign in with Google** · Tool Routing 与 **Worker 子代理（`ask_gemini`）** 开关 · 一键 Gateway 模式模型路由 | [说明](extensions/antigravity/README.md) · [MCP 核心](extensions/mcp/README.md) |
| **Pi / GooeyPi** | `pi install npm:pi-gemini-app` | `/login gemini-app` · `/gemini-quota` | [npm](https://www.npmjs.com/package/pi-gemini-app) · [Pi Packages](https://pi.dev/packages/pi-gemini-app?name=pi-gemini-app) · [说明](extensions/pi/README.md) |
| **OpenClaw** | `openclaw plugins install openclaw-gemini-app` *（或 `npm:openclaw-gemini-app`）* | `openclaw models auth login --provider gemini-app` · `/usage` | [npm](https://www.npmjs.com/package/openclaw-gemini-app) · [ClawHub](https://clawhub.ai/shawtim/plugins/openclaw-gemini-app) · [说明](extensions/openclaw/README.md) |
| **OpenCode 与 Magpie** | OpenCode V2：`opencode plugin add opencode-gemini-app` · Magpie：`magpie plugin add opencode-gemini-app` | OpenCode：`/connect`（`gemini-app`）· Magpie：`magpie plugin login gemini-app` 或 UI 登录 | [npm](https://www.npmjs.com/package/opencode-gemini-app) · [Magpie](https://usemagpie.ai/p/opencode-gemini-app) · [说明](extensions/opencode/README.md) |
| **独立 MCP 与本地 Proxy** | MCP（stdio）：`npx -y mcp-gemini-app` · 本地 OpenAI 桥接（免 `git clone`）：`npx -y mcp-gemini-app proxy` | `npx -y mcp-gemini-app login` · `quota` · 三语 MCP App 面板（`gemini_account`）· `gemini_generate_{image,music,video}` | [npm](https://www.npmjs.com/package/mcp-gemini-app) · [说明](extensions/mcp/README.md) |
| **独立 CLI** | `npm i -g gemini-app-cli` *（或 `npx -y gemini-app-cli ask "..."`）* | `gemini-app login` · `ask` · `search` · `image` · `music` · `video` · `--schema` · `--tools readonly` | [npm](https://www.npmjs.com/package/gemini-app-cli) · [说明](extensions/cli/README.md) · [SKILL](extensions/cli/SKILL.md) |

全部 6 个独立扩展均以单账户 Google OAuth 直连原生 HTTP/2，零第三方运行时依赖（支持 `15s` PING 保活、`HTTPS_PROXY`、256 工具声明、并发多图与 PDF 上传、免费账户自动切换 `gemini-auto`）。运行 `npx -y mcp-gemini-app proxy` 也可免 `git clone` 即时启动单账户本地 OpenAI 端点。

### 路线 B — Docker 与源码部署（多账户网关）

**Docker（GHCR 预构建多架构镜像 `linux/amd64` & `linux/arm64`，免 `git clone`）：**

```bash
read -r -s -p '管理员密码（至少 12 位）: ' GATEWAY_ADMIN_PASSWORD; echo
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
<summary><strong>或全局安装／从源码构建启动（Node.js / Docker Compose）</strong></summary>

```bash
# 全局安装
npm i -g gemini-app2api && gemini-app2api

# 或从源码构建
git clone https://github.com/ShawTim/gemini-app2api.git && cd gemini-app2api
npm ci --omit=dev --ignore-scripts
npm start
```

或使用 Docker Compose：

```bash
git clone https://github.com/ShawTim/gemini-app2api.git && cd gemini-app2api
read -r -s -p '管理员密码（至少 12 位）: ' GATEWAY_ADMIN_PASSWORD; echo
export GATEWAY_ADMIN_PASSWORD && docker compose up -d --build
```

自定义端口、TLS 反向代理与远程 SSH 隧道请参见[运维指南](docs/OPERATIONS.md#docker--linux-loopback-publishing--linux-docker-本機發佈)。

</details>

启用 `GATEWAY_PERSISTENT_CHAT=1` 可为普通 Chat/Responses 使用持久会话，实测恢复 Neon 和 Helium，Carbon 仍返回 `MODEL_DOWNGRADE_REJECTED`。会话沿用现有 continuation cache，闲置 60 分钟失效，自动清理另留 5 分钟余量，每 60 秒检查。未复用的会话在 turn 结束后即可删除。待删 ID 持久化，失败保留并 backoff 重试，重启补删。仅删除网关自身记录的会话。Google 历史在删除成功前可见，无法保证 Google 后端副本立即清除，也无法撤销先前的 memory、训练或人工审阅。默认关闭，media、native search/YouTube 和账号测试保持原来的 temporary chat 行为，账号测试仍可能报告降级。

<a id="account-privacy"></a>
<details>
<summary><strong>账户隐私与上游保留政策核对表（登录前必读）</strong></summary>

- **本地网关与扩展：** 本地磁盘**零提示词／回复存储**。多轮对话续接仅在纯内存使用**前缀缓存**（默认闲置 `60m`／最长 `3h`，可通过 `GEMINI_PREFIX_CACHE_*_MINUTES` 调整），且只保存不透明续接句柄。
- **Google 上游保留政策：** `gemini-auto`、搜索、生图与音乐均以零记录临时对话运行（`gemini-auto` 支持 `1014` 续接前缀缓存）。明确指定模型（**`gemini-neon`（默认）、`gemini-carbon`、`gemini-helium`**）、Veo **视频／GIF 生成**及可选 **YouTube 视频分析**必须开启 **Gemini 历史记录**并以非临时对话运行（Veo 与 YouTube 完成后会自动尽力执行 `DeleteConversation` 清理，但若清理失败仍可能留存于 Gemini 历史记录中；共用同一账户时 API 密钥**无法**隔离不同用户；`store: false` 或关闭前缀缓存也不会改变 Google 的保留设置）。
- **请求触发自动删除（默认开启）：** 在新请求进入或回合结束时尽力尝试删除上游已淘汰／逐出、未命中缓存或失败／中断的明确指定模型对话——**无独立后台调度器或守护进程**（若删除失败或被丢弃，该轮对话仍可能留存于 Gemini 历史记录中）。可在后台 **设置** 开关，或通过 `GATEWAY_AUTO_DELETE_CONVERSATIONS=0`（网关）／`GEMINI_AUTO_DELETE_CONVERSATIONS=0`（扩展）停用。
- **仅限人工操作的 Clear ALL 清除全部对话：** 可通过 **管理台 → 账户**、**MCP App 面板**（`gemini_account`）、`gemini-app conversations clear-all`、`mcp-gemini-app conversations clear-all` 或 Pi／OpenClaw 的 `/gemini-clear-chats` 手动永久清除账户上所有已保存的 Gemini 对话——绝不暴露给任何 LLM 可调用工具。

请逐一检查账户池中**每个账户**（含备用账户）：

1. **保持历史记录开启并设置自动删除：** 关闭历史记录会导致明确指定模型失败；请保持开启（可在管理台或 MCP App 经明确确认切换，并在 [Google Gemini 活动记录](https://myactivity.google.com/product/gemini) 设置官方**自动删除期限**（例如 3 个月）；系统绝不会自动后台修改；详见 [Google 数据保留说明](https://support.google.com/gemini/answer/13278892?hl=zh-CN)）。
2. **关闭记忆与个人指令：** 关闭**记忆功能**（可在管理台或 MCP App 一键关闭，或在“设置 → [个性化智能服务](https://support.google.com/gemini/answer/16598625?hl=zh-CN)”手动关闭），并检查“你向 Gemini 提供的指令”。
3. **断开私人应用关联：** 在“自定义 → 连接器”中[移除 Gmail、云端硬盘、日历与相册](https://support.google.com/gemini/answer/13695044?hl=zh-CN)；仅对受信任调用方开启 `native_youtube`。

发送前请移除密码与密钥，管理台切勿公开，不用 MCP 请停用 `/mcp`。另注：`native_search: true` 一律以 `gemini-auto` 运行。详见[安全策略](SECURITY.md)。

</details>

---

<a id="multimodal-hub"></a>
## 一站式多模态生成与阅读中心

有别于一般纯文本 API 代理，**Gemini App2API** 将你的 Gemini 订阅直接变成统一的**多模态创作与分析站台**，同一套零依赖架构同时覆盖 REST API、MCP 工具与独立 CLI：

| 能力 | 原生引擎 | 网关 REST API | MCP 工具 | 独立 CLI |
|---|---|---|---|---|
| **生图与改图** | **Nano Banana** *（零记录临时对话）* | `POST /v1/images/generations` | `gemini_generate_image` | `gemini-app image` |
| **音乐生成** | **Lyria 3.5** *（MP3 / MP4，临时对话）* | `POST /v1/music/generations` | `gemini_generate_music` | `gemini-app music` |
| **视频与图生片** | **Veo** *（16:9 / 9:16 MP4 & GIF；自动清理）* | `POST /v1/videos/generations` | `gemini_generate_video` | `gemini-app video` |
| **原生多媒体阅读** | 并发 HTTP/2 *（单次 `256` 文件／单文件 `20 MiB`）* | `/v1/*`、`/v1/messages`、`/v1beta` | `ask_gemini` | `-i` · `--pdf` · `-f` |
| **网页搜索与 YouTube** | Google 搜索＋可选 YouTube 视频摘要 | `native_search: true` / `googleSearch` | `gemini_search` · `gemini_youtube` | `gemini-app search` |

```sh
# 通过同一个本地网关直接生成图片（Nano Banana）、音乐（Lyria 3.5）与视频（Veo）
curl -fsS http://127.0.0.1:18989/v1/images/generations -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" -H "Content-Type: application/json" -d '{"prompt":"Minimalist isometric server rack at dusk"}'
curl -fsS http://127.0.0.1:18989/v1/music/generations  -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" -H "Content-Type: application/json" -d '{"prompt":"Warm lo-fi synth beat for late-night coding"}'
curl -fsS http://127.0.0.1:18989/v1/videos/generations -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" -H "Content-Type: application/json" -d '{"prompt":"Slow drone pan over a misty mountain ridge","aspect_ratio":"16:9"}'
```

---

<a id="connect-your-client"></a>
## 连接客户端

单个网关客户端 API Key 即可同时驱动**全部 4 种原生协议**，共享同一多账户池、粘性会话与 `1014` 纯内存前缀缓存：

| 配置项 | 填写值 |
|---|---|
| **OpenAI（`/v1/chat/completions` & `/v1/responses`）** | `http://127.0.0.1:18989/v1` *（Codex CLI、Cursor、Cline、Kilo Code、Copilot BYOK、OpenAI SDK）* |
| **Anthropic（`/v1/messages` & `count_tokens`）** | `http://127.0.0.1:18989` *（切勿加 `/v1` —— Claude Code `ANTHROPIC_BASE_URL`、Anthropic SDK、CC Switch）* |
| **Google Gemini（`/v1beta/models/*`）** | `http://127.0.0.1:18989` *（切勿加 `/v1` 或 `/v1beta` —— 官方 `gemini` CLI `GOOGLE_GEMINI_BASE_URL`、`@google/genai` 与 `google-genai` SDK）* |
| **Streamable HTTP MCP（`/mcp`）** | `http://127.0.0.1:18989/mcp` *（可在后台 **设置** 一键开关；stdio 桥接可用 `bin/gemini-gateway mcp`）* |
| **API Key** | 在后台 **API 密钥** 中创建的客户端密钥 *（同时支持全部 4 种协议的 `Authorization: Bearer`、`/v1/messages*` 的 `x-api-key`，以及 `/v1beta/models/*` 的 `x-goog-api-key` 或 `?key=`）* |
| **模型** | `gemini-neon` *（旗舰 Pro；`gemini-argon` 自动别名为此）*、`gemini-carbon` *（Gemini 4 Carbon；符合资格的 Google AI Pro / Ultra 账户）*、`gemini-helium` *（高速；旧称 `gemini-hydrogen` 别名为此）*、`gemini-auto` *（智能动态路由、零存储历史＋`1014` 前缀缓存；Free 默认；旧 ID `gemini-helium-low` 与 `gemini-flash-lite` 静默别名为此）*。路由限定别名：`/v1/messages*` 支持 `claude-*opus*`/`claude-*sonnet*` → `gemini-neon` 及 `claude-*haiku*` → `gemini-helium`；`/v1beta/models/*` 支持 `gemini-*pro*` → `gemini-neon`、`gemini-*flash-lite*` → `gemini-auto` 及 `gemini-*flash*` → `gemini-helium`（[参考型号对照](docs/API_SUPPORT.md#reference-model-mapping-and-downstream-catalog-boundary)） |
| **端点** | `GET /v1/models` · `POST /v1/chat/completions` · `POST /v1/responses` · `POST /v1/messages` · `POST /v1/messages/count_tokens` · `GET /v1beta/models` · `POST /v1beta/models/{model}:{generateContent,streamGenerateContent,countTokens}` · `POST /v1/{images,music,videos}/generations` · `POST /mcp`（[完整规格](docs/API_SUPPORT.md)） |

<details>
<summary><strong>更多客户端配置模板 — Codex CLI、Streamable HTTP MCP（Claude Code / Cursor / Windsurf / VS Code）、`@google/genai` SDK、Hermes Agent、VS Code Copilot BYOK、Cline / Kilo Code、CC Switch / New API / Sub2API、Cherry Studio</strong></summary>

- **OpenAI Codex CLI（`~/.codex/config.toml`）** —— 原生 `/v1/responses` 与 `namespace` 工具：
  ```toml
  model = "gemini-helium" # 或 "gemini-neon"
  model_provider = "gemini_app2api"
  model_reasoning_summary = "none"
  web_search = "disabled"

  [model_providers.gemini_app2api]
  name = "Gemini App2API"
  base_url = "http://127.0.0.1:18989/v1"
  env_key = "GEMINI_GATEWAY_KEY"
  wire_api = "responses"
  ```
- **MCP 客户端（Streamable HTTP — Claude Code、Cursor、Windsurf、Cline）** —— 通过网关多账户池提供 `ask_gemini`、`gemini_search`、`gemini_generate_image`、`gemini_generate_music`、`gemini_generate_video`、`gemini_quota` 工具：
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
  - **VS Code（`.vscode/mcp.json`）：** 顶层键改用 `"servers"`、加上 `"type": "http"`，并将 Header 写为 `"Authorization": "Bearer ${env:GEMINI_GATEWAY_KEY}"`。
  - **Codex CLI（`~/.codex/config.toml`）：** 使用 `[mcp_servers.gemini_app]` 配合 `url = "http://127.0.0.1:18989/mcp"` 与 `bearer_token_env_var = "GEMINI_GATEWAY_KEY"`。
  - **纯 stdio MCP 客户端（如 Claude Desktop）：** 运行 `npx -y mcp-gemini-app`（免网关独立版），或 `node /path/to/gemini-app2api/bin/gemini-gateway mcp`（配置 `GEMINI_GATEWAY_URL` + `GEMINI_GATEWAY_API_KEY`）。
- **Google `@google/genai` 与 Python `google-genai` SDK（`/v1beta/models/*`）：**
  - Node.js：`new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, httpOptions: { baseUrl: "http://127.0.0.1:18989" } })`
  - Python：`genai.Client(api_key=..., http_options={"base_url": "http://127.0.0.1:18989"})`
- **Hermes Agent：** 运行 `hermes model` → **Custom endpoint**（OpenAI 兼容），填入 Base URL `http://127.0.0.1:18989/v1`、API Key 与模型 `gemini-neon` / `gemini-helium` / `gemini-auto`；也可另挂载上方 MCP 使用 Veo／Lyria／Nano Banana。
- **VS Code Copilot Chat BYOK（`Chat: Manage Language Models` → OpenAI-Compatible）：**
  - *多账户网关：* Base URL `http://127.0.0.1:18989/v1`，填入 **管理台 → API 密钥** 创建的密钥。
  - *单账户免 `git clone` 代理（`npx -y mcp-gemini-app proxy`）：* 默认 Base URL `http://127.0.0.1:49690/v1`，填入 `proxy` 启动时输出的 Direct Bridge 专用 Bearer Key。
  - 新增 `gemini-neon`、`gemini-helium` 或 `gemini-auto` 并开启 **Tool Calling** 与 **Vision**。
- **Cline / Kilo Code / Cursor / Cherry Studio / Open WebUI / OpenAI SDK：** 新增 OpenAI 兼容供应商，Base URL 填 `http://127.0.0.1:18989/v1`，模型填 `gemini-neon`、`gemini-carbon`、`gemini-helium`、`gemini-auto`（Cursor 云端中继需 HTTPS）。完整示例见 [`examples/client.mjs`](examples/client.mjs) 与 [`examples/client.py`](examples/client.py)。
- **上游分发枢纽（CC Switch、New API、Sub2API）：** 可直接作为 **Anthropic Messages** 供应商（`http://127.0.0.1:18989`，不含 `/v1`）、**Google Gemini（`/v1beta`）** 供应商（`http://127.0.0.1:18989`，不含 `/v1beta`）或 **OpenAI 兼容**渠道接入（跨容器部署请改用容器或内网地址而非 `127.0.0.1`）。

</details>

---

<a id="quota-consumption"></a>
## 模型与配额

| 模型别名 | 定位 | 原生模式 | 建议 `context_window` |
|---|---|---:|---|
| **`gemini-neon`** | Gemini 4 Neon 旗舰 Pro 深度推理与开发（`gemini-argon` 自动别名为此） | `PRO` (`3`) | `256,000` |
| **`gemini-carbon`** | Gemini 4 Carbon（Gemini 应用模式 8）；适用于符合资格的 Google AI Pro / Ultra 账户（排除 Free 及 Plus；实际权限视账户而定）。`256,000` 与 Neon 为同一建议值，尚未对 Carbon 做过大海捞针测试 | `ULTRA` (`8`) | `256,000` |
| **`gemini-helium`** | FAST 快速模式（旧名称：`gemini-hydrogen`） | `FAST` (`1`) | `256,000` |
| **`gemini-auto`** | 智能动态路由（网关 `/v1/*` 与所有扩展一等支持；Free 默认；旧 ID `gemini-helium-low` 与 `gemini-flash-lite` 静默别名为此）。零记录临时对话＋`1014` 前缀缓存；支持 `native_search`；**无 thinking 控制**。 | `Auto` | `128,000` *（扩展声明；网关 `/v1/models` 省略此栏）* |

**Free 方案账户**在所有扩展会自动解析为 `gemini-auto`；网关账户池亦永不把 `gemini-neon`、`gemini-carbon` 或 `gemini-helium` 明确聊天请求路由到已确认 Free 账户（无付费账户时返回 `400 MODEL_REQUIRES_PAID_PLAN`）。

Gemini AI Pro 账户实测 `GetUsageInfo` 参考数据（`neon_pro_policy`，非官方 SLA 承诺）：

| 工程负载 | `gemini-helium` | `gemini-neon` | Neon 倍率 |
|---|---|---|---:|
| 大型 Code Review＋全文件重写（`thinking=2`） | 每周 `~0.12%`（`~76s`） | 每周 `~0.25%`（`~198s`） | `~2.0×` |
| 多工具 Agent 调用步骤（`thinking=2`） | 每周 `~0.024%`（`~8s`） | 每周 `~0.037%`（`~14s`） | `~1.56×` |
| 标准 ~14 KB 规划输出（`thinking=0`） | 每周 `~0.017%`（`~28s`） | 每周 `~0.086%`（`~36s`） | `~5.1×` |
| 单账户 5 小时滚动窗口推估容量 | `~40` 次大重写 / `~210` 次工具步 | `~20` 次大重写 / `~135` 次工具步 | — |


---

## 生态定位与对比

<p align="center">
  <img src="docs/assets/mgga.jpg" alt="MGGA — 顶级底层模型 vs 消费级受限外壳" width="320" />
  <br />
  <sub><strong>MGGA — Make Gemini Great Again：</strong>将顶级 Gemini 模型从消费级聊天外壳解放到真正的工程工具链。</sub>
</p>

| 工具／方案 | 主要定位 | 与 Gemini App2API 的差异或互补关系 |
|---|---|---|
| **Gemini App2API** *（本项目）* | 直连 Gemini App HTTP/2（`ProcessQuery`）网关＋6 个独立插件／CLI | **四协议原生支持**（`/v1/*`、`/v1/messages`、`/v1beta`、`/mcp`）、**`0` 生产依赖**、静默降级 fail-closed 归因、`1014` 前缀缓存，并涵盖 **Nano Banana＋Lyria 3.5＋Veo MP4/GIF＋并发 PDF／媒体** |
| **CLIProxyAPI / Cloud Code 代理** | 多供应商 CLI／IDE OAuth 中继 | 上游与模型线不同：Cloud Code／IDE OAuth 主打文本与写码；Gemini App2API 针对消费级 **Gemini App** 订阅层级与原生多媒体（Veo／Lyria／Nano Banana） |
| **New API / Sub2API / CC Switch** | 集中式 API 分发枢纽与配置切换器 | **完全互补：** 直接将 Gemini App2API 挂为其背后的 OpenAI、Anthropic（`/v1/messages`）或 Gemini（`/v1beta`）上游渠道 |
| **LiteLLM / claude-code-router** | 多供应商 API Key 路由器 | 面向按量计费 API Key；Gemini App2API 直接驱动消费级 Gemini OAuth 订阅，并附带免服务器独立插件（`Pi`、`OpenClaw`、`OpenCode/Magpie`、`Antigravity`、`MCP`、`CLI`） |
| **网页版 / Cookie 爬虫** | 浏览器会话／Playwright 封装 | 需维护 Cookie 续期或浏览器运行时，工具与降级校验视实现而定；Gemini App2API 采用纯 Node.js HTTP/2 OAuth（`0600` 本地状态）与经验证的模型归因 |

**工程核心亮点：**
- **稳定传输与代理支持：** `15s` HTTP/2 `PING`＋TCP 保活、零依赖 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` 隧道、关机重启返回可重试 `503 SERVER_SHUTDOWN`，以及有界自动恢复。
- **专为长流程 E2E 与 Agent 循环打造：** 支持最多 `256` 个工具声明（`512 KiB` / `16,384` 节点）、结构化输出（`json_schema` / `json_object`）、可选 `native_search` 网页引用、原生多媒体生成（`/v1/{images,music,videos}/generations`、MCP `gemini_generate_*`、CLI `image`/`music`/`video`），以及并发 HTTP/2 多模态上传（`256` 个附件／单文件 `20 MiB`＋同账户纯内存 `blobId` 缓存）。
- **零依赖安全与三语管理台：** `0700`/`0600` 私密状态、`scrypt` 密码哈希、SHA-256 密钥库、CSRF/Origin 防护、`POST /mcp` 一键开关、一键脱敏错误诊断包、高级请求筛选器，以及附本地时区配额重置倒计时的零提示词日志观测后台（`English` / `繁體中文` / `简体中文`）。

<details>
<summary><strong>更多管理台截图（浅色主题 &amp; 移动端中文）</strong></summary>

| 浅色主题 —— 账户侧栏详情 | 移动端 —— 中文界面 |
|---|---|
| ![浅色主题](docs/assets/admin-v2-demo-light-desktop.png) | ![移动端管理台](docs/assets/admin-v2-demo-zh-hk-mobile.png) |

</details>

---

## 文档索引

| 文档 | 说明 |
|---|---|
| [Antigravity 插件（`extensions/antigravity/README.md`）](extensions/antigravity/README.md) | 适用于 Antigravity App、IDE 与 `agy` CLI 的独立 `agy-gemini-app` 插件（交互 MCP App 面板、Tool Routing 开关、`gemini-app-worker`） |
| [Pi 扩展（`extensions/pi/README.md`）](extensions/pi/README.md) | 适用于 Pi Coding Agent 与 GooeyPi 的独立 `pi-gemini-app` 插件 |
| [OpenClaw 插件（`extensions/openclaw/README.md`）](extensions/openclaw/README.md) | 适用于 OpenClaw 与 ClawHub 的独立 `openclaw-gemini-app` Provider 插件 |
| [OpenCode 与 Magpie 插件（`extensions/opencode/README.md`）](extensions/opencode/README.md) | 适用于 OpenCode V2/V1 与 Magpie 的独立 `opencode-gemini-app` 原生 Provider 插件 |
| [MCP 服务器（`extensions/mcp/README.md`）](extensions/mcp/README.md) | 独立 stdio MCP 服务器与 `proxy` 桥接（`ask_gemini`、`gemini_search`、`gemini_generate_{image,music,video}`、`gemini_quota`、`gemini_account` MCP App 面板） |
| [独立 CLI（`extensions/cli/README.md`）](extensions/cli/README.md) | 非交互式 Unix CLI（`gemini-app-cli`），支持 `--schema`、`-f`/`-i`/`--pdf`、`search`、`image`、`music`、`video`、只读 `--tools readonly` 与附包 [SKILL.md](extensions/cli/SKILL.md) |
| [自定义 OAuth 客户端（`docs/CUSTOM_OAUTH_CLIENT.md`）](docs/CUSTOM_OAUTH_CLIENT.md) | 被 Google 限制只允许特定 OAuth 客户端的账号（`403 Account Restricted`）、必须匹配的客户端类型，以及如何读取桌面端客户端凭据 |
| [API 支持规格（`docs/API_SUPPORT.md`）](docs/API_SUPPORT.md) | 端点、工具、结构化输出、图片、`native_search` 与错误码 |
| [运维指南（`docs/OPERATIONS.md`）](docs/OPERATIONS.md) | `.env` 配置、Docker Compose、TLS 反向代理、`launchd` 与故障排查 |
| [完成与失败语义（`docs/COMPLETION_CONTRACT.md`）](docs/COMPLETION_CONTRACT.md) | 部分输出保留、零输出 `GENERATION_FAILED` 与 Agent 循环安全 |
| [账户生命周期（`docs/ACCOUNT_LIFECYCLE.md`）](docs/ACCOUNT_LIFECYCLE.md) · [限额与锁定（`docs/LOCKS_AND_LIMITS.md`）](docs/LOCKS_AND_LIMITS.md) | OAuth、ToS 条款、配额遥测、并发与负载边界 |
| [测试契约（`docs/CURRENT_CONTRACT_TESTS.md`）](docs/CURRENT_CONTRACT_TESTS.md) · [安全性（`SECURITY.md`）](SECURITY.md) · [更新日志（`CHANGELOG.md`）](CHANGELOG.md) | 离线 E2E 测试集、安全模型与版本历史 |

---

<div align="center">

[MIT 许可证](LICENSE) · [免责声明](DISCLAIMER.md) · [安全策略](SECURITY.md) · [贡献指南](CONTRIBUTING.md) · [赞助支持](https://github.com/sponsors/ShawTim)

<sub>非官方自托管互通性软件。不分发任何 Google 二进制文件、凭据、Token、账户或模型额度。赞助纯属自愿支持开源维护与测试成本；所有功能完全免费开放，不设付费墙或商业 SLA。</sub>

</div>
