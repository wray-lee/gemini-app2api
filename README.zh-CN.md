<div align="center">

<img src="extensions/antigravity/assets/logo.png" alt="Gemini App2API" width="120" />

# Gemini App2API

**你的编码 Agent、你的 Gemini 订阅账户、零依赖原生 HTTP/2。**

通过免服务器的独立进程内插件／CLI，或支持多账户池化、经验证的 Gemini 4 模型归因、原生 **Nano Banana** 生图／改图、**Lyria 3.5** 音乐、**Veo** MP4/GIF 视频及图生片、原生 PDF／图片／音频／视频阅读与 `POST /mcp` 的纯 Node.js 网关，将你符合资格的 Google Gemini 账户直接接入 **Antigravity**、**Pi**、**OpenClaw**、**OpenCode 与 Magpie**、**Hermes Agent**、**VS Code Copilot BYOK**、**Claude Code**、**Cursor**、**Cline**、**Kilo Code**、**Codex CLI**、**MCP 客户端**、**独立命令行（CLI）**与官方 OpenAI SDK。

[![CI](https://github.com/ShawTim/gemini-app2api/actions/workflows/ci.yml/badge.svg)](https://github.com/ShawTim/gemini-app2api/actions/workflows/ci.yml)
[![GitHub Stars](https://img.shields.io/github/stars/ShawTim/gemini-app2api?style=social)](https://github.com/ShawTim/gemini-app2api)
![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-339933?logo=nodedotjs&logoColor=white)
![Zero Runtime Dependencies](https://img.shields.io/badge/runtime%20dependencies-0-0A84FF)
[![License: MIT](https://img.shields.io/badge/license-MIT-64748B)](LICENSE)
[![Sponsor on GitHub](https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-EA4AAA?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/ShawTim)

[English](README.md) · [繁體中文](README.zh.md) · **简体中文** · [快速开始](#quick-start) · [账户隐私](#account-privacy) · [连接客户端](#connect-your-client) · [模型与配额](#quota-consumption) · [API 参考](docs/API_SUPPORT.md) · [运维指南](docs/OPERATIONS.md)

</div>

![Gemini App2API 运维管理台 —— 深色主题（合成演示数据）](docs/assets/admin-v2-demo-dark-desktop.png)

> [!IMPORTANT]
> **非官方互通性研究项目 —— 建议个人自建自用，并使用专用 Google 账户。** 与 Google 无任何关联或背书关系；本项目不分发任何凭据、Token 或 Google 二进制文件。明确指定模型（`gemini-neon`、`gemini-carbon`、`gemini-helium`）、Veo 视频及可选 YouTube 必须开启 **Gemini 历史记录**，且默认启用请求触发上游自动删除（本地磁盘零提示词存储）。登录前请先阅读 [DISCLAIMER.md](DISCLAIMER.md) 与下方隐私核对表。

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

<a id="quick-start"></a>
## 快速开始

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

全部 6 个独立扩展均以单账户 Google OAuth 直连原生 HTTP/2，零第三方运行时依赖（无需启动网关服务器；支持 `15s` PING 保活、`HTTPS_PROXY`、256 工具声明、并发多图与 PDF 上传、免费账户自动切换 `gemini-auto`）。**Antigravity 插件（`agy-gemini-app`）** 提供三语（`EN`/`繁`/`简`）交互式 MCP App 设置与配额面板（含本地时区配额重置倒计时）、按 profile 隔离的 Tool Routing 开关（Nano Banana 生图、Lyria 3.5 音乐、Veo MP4/GIF 视频及图生片、Google 搜索、YouTube 摘要）、一键 **Worker 子代理（`ask_gemini`）** 开关，以及 **Gateway 模式**一键全局模型路由。运行 `npx -y mcp-gemini-app proxy` 也可免 `git clone` 即时启动单账户本地 OpenAI 端点。

### 路线 B — 自托管多账户 OpenAI 兼容与 MCP 网关服务器

需要 **多账户池化、自动容错（Failover）、Session 亲和与三语运维管理台**？请启动自托管网关（支持 **Node.js `>= 22`** 或 **Docker**，兼容 macOS / Linux / Windows / WSL2）。

**Node.js（`npx`，免 `git clone`）：**

```bash
npx -y gemini-app2api
# 或全局安装：npm i -g gemini-app2api && gemini-app2api
```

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
<summary><strong>或从源码构建并启动（Node.js / Docker Compose）</strong></summary>

```bash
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

**在浏览器中完成配置：** 打开 **http://127.0.0.1:18989/admin/** → **账户 → + Google 登录** → 点击 **测试** 验证权限 → **API 密钥 → 创建密钥**。

---

<a id="connect-your-client"></a>
## 连接客户端

| 配置项 | 填写值 |
|---|---|
| **Base URL** | `http://127.0.0.1:18989/v1` *（或 Compose 内网 `http://gateway:18989/v1`／自定义 HTTPS 代理）* |
| **MCP 端点** | `http://127.0.0.1:18989/mcp` *（Streamable HTTP；可在后台 **设置** 一键开关；stdio 桥接可用 `bin/gemini-gateway mcp`）* |
| **API Key** | 在后台 **API 密钥** 中创建的客户端密钥 *（同时鉴权 `/v1/*` 与 `/mcp`）* |
| **模型** | `gemini-neon` *（旗舰 Pro；`gemini-argon` 自动别名为此）*、`gemini-carbon` *（Gemini 4 Carbon；符合资格的 Google AI Pro / Ultra 账户）*、`gemini-helium` *（高速；旧称 `gemini-hydrogen` 别名为此）*、`gemini-auto` *（智能动态路由、零存储历史＋`1014` 前缀缓存；网关 `/v1/*` 与全扩展一等支持、Free 默认；旧 ID `gemini-helium-low` 与 `gemini-flash-lite` 静默别名为此）*（[参考型号对照](docs/API_SUPPORT.md#reference-model-mapping-and-downstream-catalog-boundary)） |
| **端点** | `GET /v1/models` · `POST /v1/chat/completions` · `POST /v1/responses` · `POST /v1/images/generations` · `POST /v1/music/generations` · `POST /v1/videos/generations` · `POST /mcp`（[完整规格](docs/API_SUPPORT.md)） |

```sh
curl -fsS http://127.0.0.1:18989/v1/chat/completions \
  -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gemini-neon","messages":[{"role":"user","content":"你好！"}]}'
```

<details>
<summary><strong>常用客户端配置模板 — MCP（Claude Code / Cursor / Windsurf / VS Code）、Hermes Agent、VS Code Copilot BYOK、Codex CLI、Cline / Kilo Code、New API / Sub2API / CC Switch、Cherry Studio</strong></summary>

- **MCP 客户端（Streamable HTTP — Claude Code、Cursor、Windsurf、Cline）** —— 通过网关多账户池提供 `ask_gemini`、`gemini_search`、`gemini_generate_image`、`gemini_generate_music`、`gemini_generate_video`、`gemini_quota` 工具（请按客户端语法调整环境变量插值，或在管理台直接复制模板）：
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
  - **VS Code（`.vscode/mcp.json`）：** 顶层键请改用 `"servers"`、加上 `"type": "http"`，并将 Header 写为 `"Authorization": "Bearer ${env:GEMINI_GATEWAY_KEY}"`。
  - **Codex CLI（`~/.codex/config.toml`）：** 请使用 `[mcp_servers.gemini_app]` 配合 `url = "http://127.0.0.1:18989/mcp"` 与 `bearer_token_env_var = "GEMINI_GATEWAY_KEY"`。
  - **纯 stdio MCP 客户端（如 Claude Desktop）：** 运行 `npx -y mcp-gemini-app`（免网关独立版），或 `node /path/to/gemini-app2api/bin/gemini-gateway mcp`（配置 `GEMINI_GATEWAY_URL` + `GEMINI_GATEWAY_API_KEY`）。
- **Hermes Agent：** 运行 `hermes model` → **Custom endpoint**（OpenAI 兼容），填入 Base URL `http://127.0.0.1:18989/v1`（或下方独立 proxy 地址）、API Key 与模型 `gemini-neon` / `gemini-helium` / `gemini-auto`；也可另挂载上方 MCP 使用 Veo／Lyria／Nano Banana。
- **VS Code Copilot Chat BYOK（`Chat: Manage Language Models` → OpenAI-Compatible）：**
  - *多账户网关：* Base URL `http://127.0.0.1:18989/v1`，填入 **管理台 → API 密钥** 创建的密钥。
  - *单账户免 `git clone` 代理（`npx -y mcp-gemini-app proxy`）：* 默认 Base URL `http://127.0.0.1:49690/v1`，填入 `proxy` 启动时输出的 Direct Bridge 专用 Bearer Key（非管理台 API Key）。
  - 新增 `gemini-neon`、`gemini-helium` 或 `gemini-auto` 并开启 **Tool Calling** 与 **Vision**。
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
- **Cline / Kilo Code：** 选择 `OpenAI Compatible`，Base URL 填 `http://127.0.0.1:18989/v1`，模型填 `gemini-helium` 或 `gemini-neon`。
- **Cursor：** Settings → Models 新增 `gemini-neon` / `gemini-helium` → 开启 Override OpenAI Base URL（若经过 Cursor 云端中继需配置 HTTPS 隧道）。
- **Cherry Studio / Open WebUI / OpenAI SDK：** 新增 OpenAI 兼容供应商，Base URL 填 `http://127.0.0.1:18989/v1`，模型填 `gemini-neon`、`gemini-carbon`、`gemini-helium`、`gemini-auto`；完整示例见 [`examples/client.mjs`](examples/client.mjs) 与 [`examples/client.py`](examples/client.py)。
- **上游分发枢纽（New API、Sub2API、CC Switch）：** 以 OpenAI 兼容渠道接入并填入网关 Bearer Key；请按各枢纽的 Base URL 规则填写（例如会自动拼接 `/v1/...` 的 New API 适配器应填不含 `/v1` 的 origin `http://<host>:18989`），若枢纽与网关位于不同容器请改用容器或内网地址而非 `127.0.0.1`。

</details>

---

<a id="quota-consumption"></a>
## 模型与配额

| 模型别名 | 定位 | 原生模式 | 建议 `context_window` |
|---|---|---:|---|
| **`gemini-neon`** | Gemini 4 Neon 旗舰 Pro 深度推理与开发（`gemini-argon` 自动别名为此） | `PRO` (`3`) | `256,000` |
| **`gemini-carbon`** | Gemini 4 Carbon（Gemini 应用模式 8）；适用于符合资格的 Google AI Pro / Ultra 账户（排除 Free 及 Plus；实际权限视账户而定）。`256,000` 与 Neon 为同一建议值（走同一应用路径），尚未对 Carbon 做过大海捞针测试 | `ULTRA` (`8`) | `256,000` |
| **`gemini-helium`** | FAST 快速模式（旧名称：`gemini-hydrogen`） | `FAST` (`1`) | `256,000` |
| **`gemini-auto`** | 智能动态路由（网关 `/v1/*` 与所有扩展一等支持；Free 默认；旧 ID `gemini-helium-low` 与 `gemini-flash-lite` 静默别名为此）。以零记录临时对话运行并支持 `1014` 前缀缓存续接；支持 `native_search`；**无 thinking 控制**（纯对话不发送 thinking level）。 | `Auto` | `128,000` *（扩展声明；网关 `/v1/models` 省略此栏）* |

**Free 方案账户**在网关及所有扩展统一使用 `gemini-auto`（零存储历史、`1014` 前缀缓存、无 thinking 控制；旧 `gemini-helium-low` 与 `gemini-flash-lite` 会静默别名至 `gemini-auto`）。各扩展会自动将 Free 账户请求解析为 `gemini-auto`；网关账户池亦永不把 `gemini-neon`、`gemini-carbon` 或 `gemini-helium` 明确聊天请求路由到已确认 Free 账户（池中没有付费账户时返回 `400 MODEL_REQUIRES_PAID_PLAN`）。

Gemini AI Pro 账户实测 `GetUsageInfo` 参考数据（`neon_pro_policy`，非官方 SLA 承诺）：

| 工程负载 | `gemini-helium` | `gemini-neon` | Neon 倍率 |
|---|---|---|---:|
| 大型 Code Review＋全文件重写（`thinking=2`） | 每周 `~0.12%`（`~76s`） | 每周 `~0.25%`（`~198s`） | `~2.0×` |
| 多工具 Agent 调用步骤（`thinking=2`） | 每周 `~0.024%`（`~8s`） | 每周 `~0.037%`（`~14s`） | `~1.56×` |
| 标准 ~14 KB 规划输出（`thinking=0`） | 每周 `~0.017%`（`~28s`） | 每周 `~0.086%`（`~36s`） | `~5.1×` |
| 单账户 5 小时滚动窗口推估容量 | `~40` 次大重写 / `~210` 次工具步 | `~20` 次大重写 / `~135` 次工具步 | — |


---

## 为什么选择 Gemini App2API？

<p align="center">
  <img src="docs/assets/mgga.jpg" alt="MGGA — 顶级底层模型 vs 消费级受限外壳" width="320" />
  <br />
  <sub><strong>MGGA — Make Gemini Great Again：</strong>将顶级 Gemini 模型从消费级聊天外壳解放到真正的工程工具链。</sub>
</p>

| 对比维度 | **Gemini App2API** | 网页版 / Cookie 爬虫 | Cloud Code OAuth 代理 | 桌面 App 注入 / MITM |
|---|---|---|---|---|
| **传输与认证** | 纯 Node.js 原生 HTTP/2（`ProcessQuery`）＋标准 Google OAuth（`0600` 私密状态） | 浏览器 Cookie / 网页会话抓取 | Cloud Code / IDE OAuth 端点 | Hook 本地二进制 / 拦截 |
| **模型真实性** | 经校验的模型归因（静默降级 fail-closed）、`1014` 纯内存前缀缓存 | 模型归因与降级检查视实现而定 | 以文字／写码端点为主；Gemini App 模式不同 | 绑定单一桌面 GUI 窗口 |
| **Agent 与多媒体** | 256 校验工具、抑制幻觉工具返回、`incomplete: true`、**Nano Banana＋Lyria 3.5＋Veo MP4/GIF＋并发 PDF/媒体** | 多轮工具与多文件上传稳定度视实现而定 | 原生多媒体（Veo/Lyria/Nano Banana）并非普遍支持 | 受限于消费级界面 |
| **资源与隐私** | Node.js `>= 22`、**`0` 生产依赖**、零磁盘提示词日志、请求触发尽力自动删除 | Playwright / Python / Go Cookie 续期栈 | 需额外代理守护进程 | 绑定系统与 App 版本 |

**核心亮点：**
- **稳定传输与代理支持：** `15s` HTTP/2 `PING`＋TCP 保活、零依赖 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` 隧道、关机重启返回可重试 `503 SERVER_SHUTDOWN`，以及有界自动恢复。
- **专为长流程 E2E 与 Agent 循环打造：** 支持最多 `256` 个工具声明（`512 KiB` / `16,384` 节点）、结构化输出（`json_schema` / `json_object`）、可选 `native_search` 网页引用、原生多媒体生成（`POST /v1/images/generations`、`POST /v1/music/generations`、`POST /v1/videos/generations` 支持 MP4/GIF 与图生片、MCP `gemini_generate_*`、CLI `image`/`music`/`video`），以及并发 HTTP/2 多模态上传 PNG/JPEG/WebP/GIF、音频、视频与原生 PDF（安全护栏 `256` 个附件／单文件 `20 MiB`＋同账户纯内存 `blobId` 缓存）。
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
