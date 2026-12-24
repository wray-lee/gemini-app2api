<div align="center">

<img src="extensions/antigravity/assets/logo.png" alt="Gemini App2API" width="120" />

# Gemini App2API

**你的開發工具、你的 Gemini 訂閱帳戶、零依賴原生 HTTP/2。**

透過免伺服器的獨立 In-Process 插件／CLI，或支援多帳戶池化、經驗證的 Gemini 4 模型歸因、原生 **Nano Banana** 生圖／改圖、**Lyria 3.5** 音樂、**Veo** MP4/GIF 影片及圖生片、原生 PDF／圖片／音訊／影片閱讀與 `POST /mcp` 的純 Node.js 閘道，將你合資格的 Google Gemini 帳戶直接接上 **Antigravity**、**Pi**、**OpenClaw**、**OpenCode 與 Magpie**、**Hermes Agent**、**VS Code Copilot BYOK**、**Claude Code**、**Cursor**、**Cline**、**Kilo Code**、**Codex CLI**、**MCP 客戶端**、**獨立命令列（CLI）**與官方 OpenAI SDK。

[![CI](https://github.com/ShawTim/gemini-app2api/actions/workflows/ci.yml/badge.svg)](https://github.com/ShawTim/gemini-app2api/actions/workflows/ci.yml)
[![GitHub Stars](https://img.shields.io/github/stars/ShawTim/gemini-app2api?style=social)](https://github.com/ShawTim/gemini-app2api)
![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-339933?logo=nodedotjs&logoColor=white)
![Zero Runtime Dependencies](https://img.shields.io/badge/runtime%20dependencies-0-0A84FF)
[![License: MIT](https://img.shields.io/badge/license-MIT-64748B)](LICENSE)
[![Sponsor on GitHub](https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-EA4AAA?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/ShawTim)

[English](README.md) · **繁體中文** · [简体中文](README.zh-CN.md) · [快速開始](#quick-start) · [帳戶私隱](#account-privacy) · [連接客戶端](#connect-your-client) · [模型與配額](#quota-consumption) · [API 參考](docs/API_SUPPORT.md) · [維運指南](docs/OPERATIONS.md)

</div>

![Gemini App2API 維運管理台 —— 深色主題（合成示範資料）](docs/assets/admin-v2-demo-dark-desktop.png)

> [!IMPORTANT]
> **非官方互通性研究專案 —— 建議個人自建自用，並使用專用 Google 帳戶。** 與 Google 無任何關聯或背書關係；本專案不分發任何憑證、Token 或 Google 二進位檔。明確指定模型（`gemini-neon`、`gemini-carbon`、`gemini-helium`）、Veo 影片與選用 YouTube 必須開啟 **Gemini 對話記錄**，且預設啟用請求觸發上游自動刪除（本機磁碟零提示詞儲存）。登入前請先閱 [DISCLAIMER.md](DISCLAIMER.md) 與下方私隱核對表。

啟用 `GATEWAY_PERSISTENT_CHAT=1` 可為普通 Chat/Responses 使用持久會話，實測恢復 Neon 和 Helium，Carbon 仍回傳 `MODEL_DOWNGRADE_REJECTED`。會話沿用現有 continuation cache，閒置 60 分鐘失效，自動清理另留 5 分鐘餘量，每 60 秒檢查。未重用的會話在 turn 結束後即可刪除。待刪 ID 持久化，失敗保留並 backoff 重試，重啟補刪。僅刪除閘道自身記錄的會話。Google 歷史在刪除成功前可見，無法保證 Google 後端副本立即清除，也無法撤銷先前的 memory、訓練或人工審閱。預設關閉，media、native search/YouTube 和帳號測試維持原有 temporary chat 行為，帳號測試仍可能回報降級。

<a id="account-privacy"></a>
<details>
<summary><strong>帳戶私隱與上游保留政策核對表（登入前必讀）</strong></summary>

- **本機閘道與擴充套件：** 本機磁碟**零提示詞／回覆儲存**。多輪對話續接僅在純記憶體使用**前綴快取**（預設閒置 `60m`／最長 `3h`，可透過 `GEMINI_PREFIX_CACHE_*_MINUTES` 調整），且只保存不透明續接控制碼。
- **Google 上游保留政策：** `gemini-auto`、搜尋、生圖與音樂均以零紀錄臨時對話執行（`gemini-auto` 支援 `1014` 續接前綴快取）。明確指定模型（**`gemini-neon`（預設）、`gemini-carbon`、`gemini-helium`**）、Veo **影片／GIF 生成**及選用 **YouTube 影片分析**必須開啟 **Gemini 對話記錄**並以非臨時對話執行（Veo 與 YouTube 完成後會自動盡力執行 `DeleteConversation` 清理，但若清理失敗仍可能留存於 Gemini 歷史紀錄中；共用同一帳戶時 API 金鑰**無法**隔離使用者；`store: false` 或關閉前綴快取亦不會改變 Google 的保留設定）。
- **請求觸發自動刪除（預設開啟）：** 於新請求進入或回合結束時盡力嘗試刪除上游已淘汰／逐出、未命中快取或失敗／中斷的明確指定模型對話——**無獨立背景排程器或常駐程式**（若刪除失敗或被捨棄，該輪對話仍可能留存於 Gemini 歷史紀錄中）。可於後台 **設定** 開關，或設 `GATEWAY_AUTO_DELETE_CONVERSATIONS=0`（閘道）／`GEMINI_AUTO_DELETE_CONVERSATIONS=0`（擴充）停用。
- **僅限人工操作的 Clear ALL 清除全部對話：** 可透過 **管理台 → 帳戶**、**MCP App 面板**（`gemini_account`）、`gemini-app conversations clear-all`、`mcp-gemini-app conversations clear-all` 或 Pi／OpenClaw 的 `/gemini-clear-chats` 手動永久清除帳戶上所有已儲存 Gemini 對話——絕不暴露給任何 LLM 可呼叫工具。

請逐一檢查帳戶池中**每個帳戶**（含備用帳戶）：

1. **維持記錄開啟並設定自動刪除：** 關閉記錄會導致明確指定模型失敗；請保持開啟（可於管理台或 MCP App 經明確確認切換，並於 [Google Gemini 活動記錄](https://myactivity.google.com/product/gemini) 設定官方**自動刪除期限**（例如 3 個月）；系統絕不會自動背景修改；詳見 [Google 資料保留說明](https://support.google.com/gemini/answer/13278892?hl=zh-HK)）。
2. **關閉記憶與個人指令：** 關閉**記憶**（可於管理台或 MCP App 一鍵關閉，或在「設定 → [個人化智能](https://support.google.com/gemini/answer/16598625?hl=zh-HK)」手動關閉），並檢查「給 Gemini 的指令」。
3. **中斷私人應用連結：** 於「自訂 → 連接工具」[移除 Gmail、雲端硬碟、日曆與相簿](https://support.google.com/gemini/answer/13695044?hl=zh-HK)；只為受信任呼叫端開啟 `native_youtube`。

送出前請移除密碼與金鑰，管理台切勿公開，不用 MCP 請停用 `/mcp`。另註：`native_search: true` 一律以 `gemini-auto` 執行。詳見[安全政策](SECURITY.md)。

</details>

---

<a id="quick-start"></a>
## 快速開始

### 路線 A — 獨立原生插件、MCP 與 CLI（免啟動閘道伺服器）

<a id="antigravity-plugin"></a><a id="pi-extension"></a><a id="openclaw-plugin"></a><a id="cli-package"></a>

| 客戶端 | 安裝／執行指令 | 登入與常用指令 | 套件連結與說明 |
|---|---|---|---|
| **Antigravity（`agy-gemini-app`）** | `agy plugin install https://github.com/ShawTim/gemini-app2api/tree/main/extensions/antigravity` *（本地：`agy plugin install ./extensions/antigravity`）* | **Gemini App Bridge** 面板一鍵 **Sign in with Google** · Tool Routing 與 **Worker 子代理（`ask_gemini`）** 開關 · 一鍵 Gateway 模式模型路由 | [說明](extensions/antigravity/README.md) · [MCP 核心](extensions/mcp/README.md) |
| **Pi / GooeyPi** | `pi install npm:pi-gemini-app` | `/login gemini-app` · `/gemini-quota` | [npm](https://www.npmjs.com/package/pi-gemini-app) · [Pi Packages](https://pi.dev/packages/pi-gemini-app?name=pi-gemini-app) · [說明](extensions/pi/README.md) |
| **OpenClaw** | `openclaw plugins install openclaw-gemini-app` *（或 `npm:openclaw-gemini-app`）* | `openclaw models auth login --provider gemini-app` · `/usage` | [npm](https://www.npmjs.com/package/openclaw-gemini-app) · [ClawHub](https://clawhub.ai/shawtim/plugins/openclaw-gemini-app) · [說明](extensions/openclaw/README.md) |
| **OpenCode 與 Magpie** | OpenCode V2：`opencode plugin add opencode-gemini-app` · Magpie：`magpie plugin add opencode-gemini-app` | OpenCode：`/connect`（`gemini-app`）· Magpie：`magpie plugin login gemini-app` 或 UI 登入 | [npm](https://www.npmjs.com/package/opencode-gemini-app) · [Magpie](https://usemagpie.ai/p/opencode-gemini-app) · [說明](extensions/opencode/README.md) |
| **獨立 MCP 與本機 Proxy** | MCP（stdio）：`npx -y mcp-gemini-app` · 本機 OpenAI 橋接（免 `git clone`）：`npx -y mcp-gemini-app proxy` | `npx -y mcp-gemini-app login` · `quota` · 三語 MCP App 面板（`gemini_account`）· `gemini_generate_{image,music,video}` | [npm](https://www.npmjs.com/package/mcp-gemini-app) · [說明](extensions/mcp/README.md) |
| **獨立 CLI** | `npm i -g gemini-app-cli` *（或 `npx -y gemini-app-cli ask "..."`）* | `gemini-app login` · `ask` · `search` · `image` · `music` · `video` · `--schema` · `--tools readonly` | [npm](https://www.npmjs.com/package/gemini-app-cli) · [說明](extensions/cli/README.md) · [SKILL](extensions/cli/SKILL.md) |

全部 6 個獨立擴充均以單帳戶 Google OAuth 直連原生 HTTP/2，零第三方執行期依賴（無需啟動閘道伺服器；支援 `15s` PING 保活、`HTTPS_PROXY`、256 工具宣告、並行多圖與 PDF 上載、免費帳號自動切換 `gemini-auto`）。**Antigravity 插件（`agy-gemini-app`）** 提供三語（`EN`/`繁`/`简`）互動式 MCP App 設定與配額面板（含本機時區配額重置倒數）、按 profile 隔離的 Tool Routing 開關（Nano Banana 生圖、Lyria 3.5 音樂、Veo MP4/GIF 影片及圖生片、Google 搜尋、YouTube 摘要）、一鍵 **Worker 子代理（`ask_gemini`）** 開關，以及 **Gateway 模式**一鍵全局模型路由。執行 `npx -y mcp-gemini-app proxy` 亦可免 `git clone` 即時啟動單帳戶本機 OpenAI 端點。

### 路線 B — 自架多帳戶 OpenAI 相容與 MCP 閘道伺服器

需要 **多帳戶池化、自動容錯（Failover）、Session 親和與三語維運管理台**？請啟動自架閘道（支援 **Node.js `>= 22`** 或 **Docker**，相容 macOS / Linux / Windows / WSL2）。

**Node.js（`npx`，免 `git clone`）：**

```bash
npx -y gemini-app2api
# 或全域安裝：npm i -g gemini-app2api && gemini-app2api
```

**Docker（GHCR 預建多架構映像 `linux/amd64` & `linux/arm64`，免 `git clone`）：**

```bash
read -r -s -p '管理密碼（至少 12 字元）: ' GATEWAY_ADMIN_PASSWORD; echo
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
<summary><strong>或由原始碼建置並啟動（Node.js / Docker Compose）</strong></summary>

```bash
git clone https://github.com/ShawTim/gemini-app2api.git && cd gemini-app2api
npm ci --omit=dev --ignore-scripts
npm start
```

或使用 Docker Compose：

```bash
git clone https://github.com/ShawTim/gemini-app2api.git && cd gemini-app2api
read -r -s -p '管理密碼（至少 12 字元）: ' GATEWAY_ADMIN_PASSWORD; echo
export GATEWAY_ADMIN_PASSWORD && docker compose up -d --build
```

自訂連接埠、TLS 反向代理與遠端 SSH 轉發請見[維運指南](docs/OPERATIONS.md#docker--linux-loopback-publishing--linux-docker-本機發佈)。

</details>

**於瀏覽器完成設定：** 開啟 **http://127.0.0.1:18989/admin/** → **Accounts → + Google sign-in** → 點擊 **Test** 驗證權限 → **API keys → Create key**。

---

<a id="connect-your-client"></a>
## 連接客戶端

| 設定項 | 填寫值 |
|---|---|
| **Base URL** | `http://127.0.0.1:18989/v1` *（或 Compose 內網 `http://gateway:18989/v1`／自訂 HTTPS 代理）* |
| **MCP 端點** | `http://127.0.0.1:18989/mcp` *（Streamable HTTP；可於後台 **設定** 一鍵開關；stdio 橋接可用 `bin/gemini-gateway mcp`）* |
| **API Key** | 於後台 **API keys** 建立的客戶端金鑰 *（同時驗證 `/v1/*` 與 `/mcp`）* |
| **模型** | `gemini-neon` *（旗艦 Pro；`gemini-argon` 自動別名至此）*、`gemini-carbon` *（Gemini 4 Carbon；符合資格的 Google AI Pro / Ultra 帳戶）*、`gemini-helium` *（高速；舊稱 `gemini-hydrogen` 別名至此）*、`gemini-auto` *（智能動態路由、零儲存歷史＋`1014` 前綴快取；Gateway `/v1/*` 與全擴充一等支援、Free 預設；舊 ID `gemini-helium-low` 與 `gemini-flash-lite` 靜默別名至此）*（[參考型號對照](docs/API_SUPPORT.md#reference-model-mapping-and-downstream-catalog-boundary)） |
| **端點** | `GET /v1/models` · `POST /v1/chat/completions` · `POST /v1/responses` · `POST /v1/images/generations` · `POST /v1/music/generations` · `POST /v1/videos/generations` · `POST /mcp`（[完整規格](docs/API_SUPPORT.md)） |

```sh
curl -fsS http://127.0.0.1:18989/v1/chat/completions \
  -H "Authorization: Bearer $GEMINI_GATEWAY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gemini-neon","messages":[{"role":"user","content":"你好！"}]}'
```

<details>
<summary><strong>常用客戶端設定範本 — MCP（Claude Code / Cursor / Windsurf / VS Code）、Hermes Agent、VS Code Copilot BYOK、Codex CLI、Cline / Kilo Code、New API / Sub2API / CC Switch、Cherry Studio</strong></summary>

- **MCP 客戶端（Streamable HTTP — Claude Code、Cursor、Windsurf、Cline）** —— 透過閘道多帳戶池提供 `ask_gemini`、`gemini_search`、`gemini_generate_image`、`gemini_generate_music`、`gemini_generate_video`、`gemini_quota` 工具（請依客戶端語法調整環境變數插值，或於管理台直接複製範本）：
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
  - **VS Code（`.vscode/mcp.json`）：** 頂層鍵請改用 `"servers"`、加上 `"type": "http"`，並將 Header 寫為 `"Authorization": "Bearer ${env:GEMINI_GATEWAY_KEY}"`。
  - **Codex CLI（`~/.codex/config.toml`）：** 請使用 `[mcp_servers.gemini_app]` 搭配 `url = "http://127.0.0.1:18989/mcp"` 與 `bearer_token_env_var = "GEMINI_GATEWAY_KEY"`。
  - **純 stdio MCP 客戶端（如 Claude Desktop）：** 執行 `npx -y mcp-gemini-app`（免閘道獨立版），或 `node /path/to/gemini-app2api/bin/gemini-gateway mcp`（設定 `GEMINI_GATEWAY_URL` + `GEMINI_GATEWAY_API_KEY`）。
- **Hermes Agent：** 執行 `hermes model` → **Custom endpoint**（OpenAI 相容），填入 Base URL `http://127.0.0.1:18989/v1`（或下方獨立 proxy 位址）、API Key 與模型 `gemini-neon` / `gemini-helium` / `gemini-auto`；亦可另掛載上方 MCP 使用 Veo／Lyria／Nano Banana。
- **VS Code Copilot Chat BYOK（`Chat: Manage Language Models` → OpenAI-Compatible）：**
  - *多帳戶閘道：* Base URL `http://127.0.0.1:18989/v1`，填入 **管理台 → API keys** 建立的金鑰。
  - *單帳戶免 `git clone` 代理（`npx -y mcp-gemini-app proxy`）：* 預設 Base URL `http://127.0.0.1:49690/v1`，填入 `proxy` 啟動時印出的 Direct Bridge 專用 Bearer Key（非管理台 API Key）。
  - 新增 `gemini-neon`、`gemini-helium` 或 `gemini-auto` 並勾選 **Tool Calling** 與 **Vision**。
- **OpenAI Codex CLI（`~/.codex/config.toml`）** —— 原生 `/v1/responses` 與 `namespace` 工具：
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
- **Cline / Kilo Code：** 選擇 `OpenAI Compatible`，Base URL `http://127.0.0.1:18989/v1`，模型填 `gemini-helium` 或 `gemini-neon`。
- **Cursor：** Settings → Models 新增 `gemini-neon` / `gemini-helium` → 開啟 Override OpenAI Base URL（若經 Cursor 雲端中繼需配置 HTTPS 隧道）。
- **Cherry Studio / Open WebUI / OpenAI SDK：** 新增 OpenAI 相容供應商，Base URL 填 `http://127.0.0.1:18989/v1`，模型填 `gemini-neon`、`gemini-carbon`、`gemini-helium`、`gemini-auto`；完整範例見 [`examples/client.mjs`](examples/client.mjs) 與 [`examples/client.py`](examples/client.py)。
- **上游分發中樞（New API、Sub2API、CC Switch）：** 以 OpenAI 相容渠道接入並填入閘道 Bearer Key；請依各中樞的 Base URL 規則填寫（例如會自動拼接 `/v1/...` 的 New API 適配器應填不含 `/v1` 的 origin `http://<host>:18989`），若中樞與閘道位於不同容器請改用容器或內網位址而非 `127.0.0.1`。

</details>

---

<a id="quota-consumption"></a>
## 模型與配額

| 模型別名 | 定位 | 原生模式 | 建議 `context_window` |
|---|---|---:|---|
| **`gemini-neon`** | Gemini 4 Neon 旗艦 Pro 深度推理與開發（`gemini-argon` 自動別名至此） | `PRO` (`3`) | `256,000` |
| **`gemini-carbon`** | Gemini 4 Carbon（Gemini 應用模式 8）；適用於符合資格的 Google AI Pro / Ultra 帳戶（排除 Free 及 Plus；實際權限視帳戶而定）。`256,000` 與 Neon 為同一建議值（走同一應用路徑），尚未對 Carbon 做過大海撈針測試 | `ULTRA` (`8`) | `256,000` |
| **`gemini-helium`** | FAST 快速模式（舊名稱：`gemini-hydrogen`） | `FAST` (`1`) | `256,000` |
| **`gemini-auto`** | 智能動態路由（Gateway `/v1/*` 與所有擴充一等支援；Free 預設；舊 ID `gemini-helium-low` 與 `gemini-flash-lite` 靜默別名至此）。以零紀錄臨時對話執行並支援 `1014` 前綴快取續接；支援 `native_search`；**無 thinking 控制**（純對話不送出 thinking level）。 | `Auto` | `128,000` *（擴充宣告；閘道 `/v1/models` 省略此欄）* |

**Free 方案帳戶**於閘道及所有擴充統一使用 `gemini-auto`（零儲存歷史、`1014` 前綴快取、無 thinking 控制；舊 `gemini-helium-low` 與 `gemini-flash-lite` 會靜默別名至 `gemini-auto`）。各擴充會自動將 Free 帳戶請求解析為 `gemini-auto`；閘道帳戶池亦永不把 `gemini-neon`、`gemini-carbon` 或 `gemini-helium` 明確聊天請求路由到已確認 Free 帳戶（池中沒有付費帳戶時回傳 `400 MODEL_REQUIRES_PAID_PLAN`）。

Gemini AI Pro 帳戶實測 `GetUsageInfo` 參考數據（`neon_pro_policy`，非官方 SLA 承諾）：

| 工程負載 | `gemini-helium` | `gemini-neon` | Neon 倍率 |
|---|---|---|---:|
| 大型 Code Review＋全檔重寫（`thinking=2`） | 每週 `~0.12%`（`~76s`） | 每週 `~0.25%`（`~198s`） | `~2.0×` |
| 多工具 Agent 呼叫步驟（`thinking=2`） | 每週 `~0.024%`（`~8s`） | 每週 `~0.037%`（`~14s`） | `~1.56×` |
| 標準 ~14 KB 規劃輸出（`thinking=0`） | 每週 `~0.017%`（`~28s`） | 每週 `~0.086%`（`~36s`） | `~5.1×` |
| 單帳號 5 小時滾動視窗推估容量 | `~40` 次大重寫 / `~210` 次工具步 | `~20` 次大重寫 / `~135` 次工具步 | — |


---

## 為什麼選擇 Gemini App2API？

<p align="center">
  <img src="docs/assets/mgga.jpg" alt="MGGA — GigaChad 底層模型 vs 消費級受限外殼" width="320" />
  <br />
  <sub><strong>MGGA — Make Gemini Great Again：</strong>將頂級 Gemini 模型從消費級聊天外殼解放到真正的工程工具鏈。</sub>
</p>

| 比較維度 | **Gemini App2API** | 網頁版 / Cookie 爬蟲 | Cloud Code OAuth 代理 | 桌面 App 注入 / MITM |
|---|---|---|---|---|
| **傳輸與驗證** | 純 Node.js 原生 HTTP/2（`ProcessQuery`）＋標準 Google OAuth（`0600` 私密狀態） | 瀏覽器 Cookie / 網頁會話抓取 | Cloud Code / IDE OAuth 端點 | Hook 本機二進位 / 攔截 |
| **模型真實性** | 經校驗的模型歸因（靜默降級 fail-closed）、`1014` 純記憶體前綴快取 | 模型歸因與降級檢查視實作而定 | 以文字／寫碼端點為主；Gemini App 模式不同 | 綁定單一桌面 GUI 視窗 |
| **Agent 與多媒體** | 256 驗證工具、抑制幻覺工具回傳、`incomplete: true`、**Nano Banana＋Lyria 3.5＋Veo MP4/GIF＋並行 PDF/媒體** | 多輪工具與多檔上載穩定度視實作而定 | 原生多媒體（Veo/Lyria/Nano Banana）並非普遍支援 | 受限於消費級介面 |
| **資源與私隱** | Node.js `>= 22`、**`0` 生產依賴**、零磁碟提示詞日誌、請求觸發盡力自動刪除 | Playwright / Python / Go Cookie 續期堆疊 | 需額外代理常駐程式 | 綁定系統與 App 版本 |

**核心亮點：**
- **穩定傳輸與代理支援：** `15s` HTTP/2 `PING`＋TCP 保活、零依賴 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` 隧道、關機重啟回傳可重試 `503 SERVER_SHUTDOWN`，以及有界自動恢復。
- **專為長流程 E2E 與 Agent 迴圈打造：** 支援最多 `256` 個工具宣告（`512 KiB` / `16,384` 節點）、結構化輸出（`json_schema` / `json_object`）、可選 `native_search` 網頁引用、原生多媒體生成（`POST /v1/images/generations`、`POST /v1/music/generations`、`POST /v1/videos/generations` 支援 MP4/GIF 與圖生片、MCP `gemini_generate_*`、CLI `image`/`music`/`video`），以及並行 HTTP/2 多模態上載 PNG/JPEG/WebP/GIF、音訊、影片與原生 PDF（安全護欄 `256` 個附件／單檔 `20 MiB`＋同帳號純記憶體 `blobId` 快取）。
- **零依賴安全與三語後台：** `0700`/`0600` 私密狀態、`scrypt` 密碼雜湊、SHA-256 金鑰庫、CSRF/Origin 防護、`POST /mcp` 一鍵開關、一鍵脫敏錯誤診斷包、進階請求篩選器，以及附本機時區配額重置倒數的零提示詞日誌觀測後台（`English` / `繁體中文` / `简体中文`）。

<details>
<summary><strong>更多管理台截圖（淺色主題 &amp; 手機版繁體中文）</strong></summary>

| 淺色主題 —— 帳戶側欄檢視 | 手機版 —— 繁體中文介面 |
|---|---|
| ![淺色主題](docs/assets/admin-v2-demo-light-desktop.png) | ![手機版管理台](docs/assets/admin-v2-demo-zh-hk-mobile.png) |

</details>

---

## 文件索引

| 文件 | 說明 |
|---|---|
| [Antigravity 插件（`extensions/antigravity/README.md`）](extensions/antigravity/README.md) | 適用於 Antigravity App、IDE 與 `agy` CLI 的獨立 `agy-gemini-app` 插件（互動 MCP App 面板、Tool Routing 開關、`gemini-app-worker`） |
| [Pi 擴充套件（`extensions/pi/README.md`）](extensions/pi/README.md) | 適用於 Pi Coding Agent 與 GooeyPi 的獨立 `pi-gemini-app` 插件 |
| [OpenClaw 插件（`extensions/openclaw/README.md`）](extensions/openclaw/README.md) | 適用於 OpenClaw 與 ClawHub 的獨立 `openclaw-gemini-app` Provider 插件 |
| [OpenCode 與 Magpie 插件（`extensions/opencode/README.md`）](extensions/opencode/README.md) | 適用於 OpenCode V2/V1 與 Magpie 的獨立 `opencode-gemini-app` 原生 Provider 插件 |
| [MCP 伺服器（`extensions/mcp/README.md`）](extensions/mcp/README.md) | 獨立 stdio MCP 伺服器與 `proxy` 橋接（`ask_gemini`、`gemini_search`、`gemini_generate_{image,music,video}`、`gemini_quota`、`gemini_account` MCP App 面板） |
| [獨立 CLI（`extensions/cli/README.md`）](extensions/cli/README.md) | 非互動式 Unix CLI（`gemini-app-cli`），支援 `--schema`、`-f`/`-i`/`--pdf`、`search`、`image`、`music`、`video`、唯讀 `--tools readonly` 與附包 [SKILL.md](extensions/cli/SKILL.md) |
| [自訂 OAuth 用戶端（`docs/CUSTOM_OAUTH_CLIENT.md`）](docs/CUSTOM_OAUTH_CLIENT.md) | 被 Google 限制只允許特定 OAuth 用戶端的帳戶（`403 Account Restricted`）、必須相符的用戶端類型，以及如何讀取桌面端用戶端憑證 |
| [API 支援規格（`docs/API_SUPPORT.md`）](docs/API_SUPPORT.md) | 端點、工具、結構化輸出、圖片、`native_search` 與錯誤代碼 |
| [維運指南（`docs/OPERATIONS.md`）](docs/OPERATIONS.md) | `.env` 設定、Docker Compose、TLS 反向代理、`launchd` 與疑難排解 |
| [完成與失敗語義（`docs/COMPLETION_CONTRACT.md`）](docs/COMPLETION_CONTRACT.md) | 部分輸出保留、零輸出 `GENERATION_FAILED` 與 Agent 迴圈安全 |
| [帳戶生命週期（`docs/ACCOUNT_LIFECYCLE.md`）](docs/ACCOUNT_LIFECYCLE.md) · [限額與鎖定（`docs/LOCKS_AND_LIMITS.md`）](docs/LOCKS_AND_LIMITS.md) | OAuth、ToS 條款、配額遙測、並行與負載邊界 |
| [測試契約（`docs/CURRENT_CONTRACT_TESTS.md`）](docs/CURRENT_CONTRACT_TESTS.md) · [安全性（`SECURITY.md`）](SECURITY.md) · [更新紀錄（`CHANGELOG.md`）](CHANGELOG.md) | 離線 E2E 測試集、安全模型與版本歷史 |

---

<div align="center">

[MIT 授權](LICENSE) · [免責聲明](DISCLAIMER.md) · [安全政策](SECURITY.md) · [貢獻指南](CONTRIBUTING.md) · [贊助支持](https://github.com/sponsors/ShawTim)

<sub>非官方自架互通性軟體。不分發任何 Google 二進位檔、憑證、Token、帳戶或模型額度。贊助純屬自願支持開源維護與測試成本；所有功能完全免費開放，不設付費牆或商業 SLA。</sub>

</div>
