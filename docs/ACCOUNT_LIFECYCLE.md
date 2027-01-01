# Account onboarding and provider availability / 帳戶啟用及供應商可用性

## Gemini privacy settings / Gemini 私隱設定

In **Accounts → account details**, you can check whether **Gemini chat history** (`bard_activity_enabled`, field `5`), **Gemini Memory** (`enable_personal_context_gemini`, field `78`), and **Media Watermark** (`enable_visible_watermark`, field `185`, visible corner logo only; invisible SynthID/C2PA watermarks cannot be disabled) are enabled on an account. The gateway reads single booleans, not chat content. A missing flag is unknown/default, not off. When Gemini History is **off**, Google forces Auto model selection for that account, so explicit models (`gemini-neon`, `gemini-helium`, `gemini-carbon`) and opt-in `native_youtube` will fail until turned on (temporary-chat flows such as `gemini-auto`, Search, Image, Music and Video still work). The gateway never changes History, Memory, or Media Watermark automatically or in the background; operators can explicitly toggle them after confirmation in the Admin Panel, with read-back verification (History and Memory changes also evict in-memory continuation cache entries for that account). Google's split **Generative AI Model Training** switches (`Chat content` and `Audio / Live`) are not exposed over mobile OAuth `RobinService`; manage them directly alongside auto-delete at [Google Gemini Activity](https://myactivity.google.com/product/gemini), and [Memory in Gemini itself](https://support.google.com/gemini/answer/16598469). On every generation, the gateway also requests that Google disable personal context (`isPersonalContextDisabled`).

Admin session, same-origin and CSRF checks are required. `POST /admin/api/accounts/:id/history`, `POST /admin/api/accounts/:id/memory`, and `POST /admin/api/accounts/:id/watermark` take `{}` and return `{ enabled, checkedAt }` (30-second per-account read throttle). `PATCH /admin/api/accounts/:id/history`, `PATCH /admin/api/accounts/:id/memory`, and `PATCH /admin/api/accounts/:id/watermark` require `{ enabled: boolean, confirmed: true }` and verify the updated state via read-back (History and Memory also evict in-memory continuation cache entries for that account). No automatic writes or preference storage on disk occur.

在「帳戶 → 帳戶詳情」可檢查該帳戶的 Gemini 對話記錄、記憶與媒體浮水印（`enable_visible_watermark`，僅控制可見角落標誌，隱形 SynthID／C2PA 無法關閉）狀態。若記錄已關閉，Google 會強制該帳戶改用 Auto 模型，明確指定模型（Neon、Helium、Carbon）與 YouTube 摘要將失敗。閘道絕不會自動或背景更改任何私隱設定；管理員可在管理台經明確確認切換（寫入後會回讀驗證，變更記錄或記憶時亦會清除該帳戶的記憶體前綴快取）。Google 拆分的「Generative AI 模型訓練」開關未經 mobile OAuth `RobinService` 開放，請直接前往 Google Gemini 活動關閉。

## Read-only subscription snapshots / 唯讀訂閱快照

Accounts display an explicitly fetched Google `GetUserStatus` subscription snapshot. The authenticated same-origin subscription action is read-only—never generation or quota mutation—and is not refused merely because that account has generation in flight. Pending requests coalesce, while the 30-second per-account throttle and bounded transport/operation deadlines remain enforced.

The `GetUserStatus` request includes `RequestMetadata` advertising `CapabilityType.ENABLE_USER_SUBSCRIPTION_TIER` (`529`), and decodes response field `user_subscription_tier` (wire field `21`) using the native `UserSubscriptionTier` enum: `0` unspecified, `1` `BASIC_USER`, `2` `TIER1`, `3` `TIER2`, `4` `LITE_USER`, `5` `TIER_NEON`—displayed as Free, AI Pro, AI Ultra, AI Plus, and Ultra/Neon (plus optional boolean field `29` `is_subscription_tier_forced`). The admin API retains native enum name/value, `rpc: "GetUserStatus"`, source, and observation/attempt timestamps. Missing, unspecified, and unrecognized values stay unknown rather than being inferred from model access or quota size.

This reflects Google's reported access tier, **not billing owner, price, renewal date, or proof of purchase**. The RPC does not establish active/cancelled/trial/forced billing details; `nativeState` and `membershipStatus` remain `null`/unknown rather than being invented. On upstream refresh failure, the prior snapshot is retained alongside error status; the UI shows current tier as unknown and any earlier observation as last confirmed (while local 30-second throttle notices preserve the current confirmed tier badge). Only bounded enum metadata is stored; raw provider responses are discarded. Passive overview reads use the local subscription snapshot only, while the explicit **Refresh all** action queries Google usage batches (see [OPERATIONS.md](OPERATIONS.md#compact-daily-console-and-real-usage-refresh)).

查詢會讀取 Google 唯讀 `GetUserStatus` 的訂閱欄位，不會生成內容、重置／更改配額，亦不更新已保存的 quota 數值。層級與付款／續訂狀態、OAuth、模型可用性分開；未知／失敗如實顯示，不更改帳戶開關、API key、條款或模型成功紀錄。

## Explicit consent for Gemini main terms

Google sign-in defaults to **sign-in only**. The adjacent **Accept Gemini ToS / 接受 Gemini 條款** switch starts **Off** and is transient: changing it sends no network request; its value is captured when sign-in begins, disabled while pending, and reset after completion, cancellation, or sign-out. Only explicit `acceptTerms: true` adds **OAuth → fetch current main-service terms version → submit acceptance for that returned version**. Unchecked or omitted consent never calls the terms RPC and preserves existing receipts on reconnect. No existing-account migration, startup scan, or batch acceptance occurs.

Each account card visibly shows **Acceptance recorded / 已記錄接受**, **Acceptance failed / 接受失敗**, or **Not confirmed / 未確認**. Unknown means no local confirmation exists, not proof that the user has not accepted in the official Gemini App. A signed-in account can use **Accept terms**, then independently confirm **I agree · accept terms**. Cancel sends no acceptance. Alternatively, you can open the official Gemini App, accept there, and return to explicitly Test or use the account; external acceptance is not automatically reflected in local receipts. An accepted receipt records an earlier operation, not a live check of subsequent App state.

登入旁邊的條款開關預設關閉；開啟代表明確同意登入後接受 Gemini 主服務條款。帳戶卡可獨立確認接受，或自行至官方 Gemini App 接受。未確認僅代表本機尚無確認紀錄，不會假設 App 內一定未接受。條款操作不會自動生成內容、啟用停用中帳戶或宣稱模型可用。

Both `GetTermsOfServiceVersion` and `AcceptTermsOfService` carry the same client-type and UI-source metadata as the gateway's native generation codec (omitting source metadata is rejected upstream with HTTP 200 / gRPC 13 `Tos version is not available for source: SOURCE_UNSPECIFIED`). The gateway requires the numeric version from lookup response field `2` and submits acceptance fields `4`/`5`/`6`/`7`/`10` (runtime user-agent `node` or validated `GEMINI_USER_AGENT` — avoid putting secrets or PII in `GEMINI_USER_AGENT` since it is also submitted in ToS field `4`, declared client, numeric main version in wire field `6`, request metadata, and timestamp). It does not borrow device IDs or App versions, hardcode terms versions, fabricate audit tokens, substitute the standalone field `1` enum, or submit Live/MCP/privacy-preference fields; a missing numeric version stops before acceptance.

Only a complete successful unary response records the accepted version and timestamp. Manual acceptance requires explicit `{ "confirmed": true }` plus admin cookie, Origin, and CSRF checks; it does not require an idle generation account. Identical pending acceptance work is shared rather than rejected. The 35-second deadline and cancellation/identity/persistence checks apply locally (though local cancellation cannot undo an acceptance already processed by Google). No normal model request silently accepts terms.

Terms failures retain the step (`version` or `accept`), bounded HTTP/gRPC status, and sanitized original Google message, rendered literally in the failure dialog and the account inspector drawer without interpreting markup as HTML. The OAuth loopback callback does not close the window prematurely: the admin console closes its owned popup only after the entire flow succeeds, leaving failure states inspectable. Account deletion and API-key revocation require an explicit confirmation dialog; ordinary toggles and model **Test** remain direct.

Automated consent tests (`test/gateway-onboarding.test.mjs` and `test/browser/terms-consent.spec.mjs`) use isolated synthetic OAuth/transport/UI fixtures: default/`false` consent sends zero terms RPCs, explicit opt-in forwards the returned main version, and manual confirmation, cancellation, error/retry, deadline/late results, persistence, and multi-account isolation are verified offline without generation.

## Normal first use / 正常首次使用

1. Install the source and initialize a dedicated private state directory (or launch directly with Docker Compose / `npm start`) as documented in [README.md](../README.md) and [OPERATIONS.md](OPERATIONS.md). Built-in fallback desktop OAuth loopback configuration is included for out-of-the-box local sign-in; no user credentials or accounts are distributed in this repository.
2. Start the gateway and open `/admin/`. Choose **Accounts → Google sign-in** once, and complete Google consent/MFA personally. Your verified email becomes the account label, and the waiting state and account list update automatically.
3. Successful OAuth means **signed in**, not model access verified. Declared models initially show **Not verified**. Dashboard loads, account creation, `/health`, and `/ready` send **no model requests**.
4. Create a separate client API key in **API keys**. A normal caller request to a declared model is the first provider inference. Only a completely validated response matching the selected model's native mode records **Last verified** for that account and model.
5. An upstream prerequisite rejection fails that request and records the sanitized error evidence. It does not create a local model block or require a manual retry allowance; a later caller request may try again. OAuth grant validity remains separate.

登入僅確認身份，模型證據起初為未驗證；正常 caller 得到完整有效回應後才記錄曾成功。上游拒絕會回傳錯誤並保留紀錄，但不會因此封鎖模型或要求本機手動解鎖。真正 OAuth grant 失效、停用帳戶及容量限制仍然分開處理。

## Independent states / 分開狀態

| Field / state | Meaning | Routing |
|---|---|---|
| `authenticationStatus: signed_in` | An approved OAuth grant exists; token refresh may still fail later. Not proof of inference. | Eligible subject to enablement, valid authentication, routing configuration, and capacity; unaffected by historical model rejections. |
| `login_required` / `auth_error` | Missing or rejected login credential. | Excluded from routing. No hidden credential reuse or consent bypass. |
| `modelStates[model].state: unverified` | No valid recorded response yet. | Eligible subject to auth/enable/routing/capacity; not a success claim. Exception, plan-based rules: `gemini-neon` and `gemini-carbon` on an account with a confirmed `free` or `plus` tier are not eligible while `unverified` (see "Plan-based routing" below). |
| `verified` | A previous complete response matched the model alias and native mode. | Historical evidence, not a future upstream guarantee. |
| `rejected` | A model-scoped upstream precondition rejection was observed. | Diagnostic only; no local admission block. |
| `blocked`, `scope: account` | Legacy unscoped rejection metadata. | Diagnostic only; not an eligibility veto. |

登入、模型證據及本地路由資格分開顯示。`verified` 僅表示曾經成功，具有時間及模式證據，不保證將來永遠可用。舊錯誤缺少模型欄位時會明確標示，而不會捏造 Helium／Neon／Carbon 分別測試過。

Neither an API caller nor an admin `PATCH` can mark a model verified: the request normalizer rejects caller state fields, and account `PATCH` rejects provider-state fields. Only the backend records a validated model outcome. Re-signing into Google does not silently clear an observed upstream rejection.

API caller 或 admin `PATCH` 均不可自行填入「已驗證」。只有後端處理有效模型回應才會記錄。重新 OAuth 登入亦不會暗中清除供應商拒絕紀錄。

## Plan-based routing for Neon and Carbon / Neon 與 Carbon 的按方案路由

Routing uses a **confirmed** subscription snapshot only. A snapshot counts as confirmed when its `source` is `official`, its `rpc` is `GetUserStatus`, and its `status` is `ok`; anything else (missing, failed, un-provenanced, or never fetched) is treated as unknown and never excludes an account.

- **Promotion policy:** The gateway decodes `GetUserStatus.user_subscription_promo` (field `33`) on the existing subscription check. A confirmed `JIO` (`2`) keeps its original tier but is excluded from automatic Carbon routing, even if previously verified, and from `quality: high` / `hd` images. `auto` tries other accounts first; on Jio it uses the standard image without an upscale RPC. `standard`, Neon and other requests keep their normal rules. `STUDENT` (`1`) is informational. Missing, unspecified and unrecognized promotions do not imply a paid subscription or trigger Jio restrictions. Refresh previously checked accounts with **Check subscription**. This is a gateway pool policy, not a Google entitlement guarantee.
- **`gemini-neon` and `gemini-carbon`:** Both Gemini 4 Neon and Gemini 4 Carbon require eligible Google AI Pro or Ultra plans (actual entitlement is still verified upstream per turn). An account with a confirmed `free` or `plus` tier stays out of `gemini-neon` and `gemini-carbon` routing unless that model's state is `verified`, and any verification older than the subscription snapshot is invalidated back to `unverified`. Apart from the Jio policy, accounts with a confirmed `pro`, `ultra`, or `ultra_neon` tier, with an unknown tier, or whose subscription was never queried are not excluded. `gemini-auto` (including legacy aliases `gemini-helium-low` and `gemini-flash-lite`) is never excluded by plan tier. Confirmed `free` accounts are hard-excluded from the published `gemini-helium` chat/Responses model (advertised thinking level `2`, `256k`) even when a Helium verification record exists: Free accounts use `gemini-auto` instead. Media generation reuses the `gemini-helium` routing key purely as a tier profile, so Free accounts stay eligible for standard images, music, and video (`excludeConfirmedFree` filters apply separately). Free-tier extension/CLI model selection is likewise limited to `gemini-auto`.
- Verification is recorded per model, so a Neon or Helium success never manufactures `gemini-carbon` verification (and Helium never manufactures `gemini-neon` verification). A Carbon turn is verified only when the resolved mode is `8` and the upstream attribution matches `/\bcarbon\b/i`.
- The subscription snapshot is updated only by the **Check subscription** action in the admin screen (`src/admin-v2/app.js`; zh-Hant label 查詢訂閱), which calls `refreshSubscription` in `src/gateway/accounts.mjs`. An account that was never checked has no confirmed snapshot and is not excluded.
- Requests with no eligible account are refused before any upstream call (`src/gateway/pool.mjs`). If every ready account is blocked for the requested published model and at least one of them is a confirmed Free account (e.g. `gemini-helium` on a Free-only pool, or Neon/Carbon on Free accounts without fresh verification), the refusal is deterministic plan access: `400 MODEL_REQUIRES_PAID_PLAN` with a message naming `gemini-auto` or a paid account. Capacity-only unavailability stays `503 NO_AVAILABLE_ACCOUNTS`, and a paid account's upstream quota failure keeps its `429` (`NATIVE_QUOTA_EXHAUSTED` / `NATIVE_QUOTA_INSUFFICIENT`).
- The per-account **Test** in the admin screen (`runTest` in `src/gateway/pool.mjs`) does not apply the plan rule: it only checks the deployment account allowlist, sign-in state, and capacity. It can therefore be used to verify Neon or Carbon on a specific account.

在管理台按「查詢訂閱」即可更新優惠資料。Google 明確標示為 Jio 的帳戶仍顯示原有訂閱等級，但閘道不會自動分配 Carbon 或 `high`／`hd` 圖片請求。`auto` 會優先用其他帳戶，選到 Jio 時則直接下載普通圖片，不要求放大。學生優惠只作顯示，未提供優惠資料亦不會視為 Jio。

上述規則僅依據已確認的官方 `GetUserStatus` 快照。已確認的 free、plus 帳戶不會進入 `gemini-neon` 或 `gemini-carbon` 路由（除非該模型在最新訂閱快照之後已驗證）；除 Jio 限制外，pro、ultra、ultra_neon、未知或未查詢的帳戶不會被排除，`gemini-auto`（含舊別名 `gemini-helium-low` 與 `gemini-flash-lite`）亦不受方案限制。已確認的 free 帳戶即使持有 Helium 驗證紀錄，亦永不進入已發佈的 `gemini-helium` 聊天／Responses 模型路由（標示 thinking level `2`、`256k`），Free 帳戶改用 `gemini-auto`。媒體生成只把 `gemini-helium` 路由鍵當作方案分層資料使用，因此 Free 帳戶仍可用於標準圖片、音樂與影片（`excludeConfirmedFree` 條件另行套用）。Free 方案的擴充／CLI 型號選單同樣僅限 `gemini-auto`。當所有就緒帳戶都被所請求的已發佈模型排除，且其中至少一個是已確認 Free 帳戶（例如只有 Free 帳戶時請求 `gemini-helium`），閘道在任何上游呼叫前回 `400 MODEL_REQUIRES_PAID_PLAN`，訊息會建議改用 `gemini-auto`（或加入付費帳戶）；單純容量不足仍為 `503 NO_AVAILABLE_ACCOUNTS`，付費帳戶的上游配額失敗則保留 `429`。

## Readiness is not an upstream probe / Readiness 並非模型探測

`/health` reports process liveness. `/ready` reports whether the default `gemini-neon` route has local routing eligibility, including:

- `defaultModel`, `eligibleAccounts`, `verifiedAccounts`, `upstreamVerified`
- `automaticModelProbes: false`

A newly signed-in account can produce `ready: true` with `upstreamVerified: false`. Readiness `503` means no eligible default-model account exists under local auth, enablement, routing, and capacity constraints—not that a historical rejection must be manually cleared. Counts reflect local observations rather than background billable probes, and a `gemini-helium` success never manufactures `gemini-neon` verification.

## No manual model unlock / 無模型人手解鎖流程

Legacy "Allow next request" controls and `POST /admin/api/accounts/:id/provider-retry` are absent. A subsequent caller request can recheck access directly without resetting history or consuming a manual grant. Rejections remain visible until a complete validated response updates verification. While upstream Google requirements still apply, the gateway never imposes its own persistent model block.

原有「允許下一個請求」流程已移除。拒絕僅屬歷史診斷證據，並非本機封鎖；您可以直接由 caller 再次發送請求，不需要解鎖、修改 prompt 或等待冷卻。Google 仍可拒絕，不能冒充成功。

## The known prerequisite failure / 已知前置條件錯誤

Observed upstream precondition message:

```text
com.google.assistant.boq.bard.application.utils.BardStatusException: Before proceeding, please accept our terms of service.
```

The upstream string uses an internal service namespace (not an instruction to install Google Assistant) and does not embed a version or URL. You can opt into explicit main-service terms acceptance in the admin console or accept directly in the official Gemini App. Not every precondition failure is a terms issue, and local state resets never fabricate upstream consent.

原文未列明哪份條款、版本或接受網址，亦不代表需要安裝 Assistant。現時可明確同意接受主服務條款，或自行至官方 Gemini App 接受；不會將所有前置條件錯誤都猜測為條款問題，亦不以本地重設冒充 Google 已接受。

## Reproducible isolated evidence / 可重現隔離證據

`test/gateway-onboarding.test.mjs` covers OAuth completion → unverified → verified transitions, precondition rejections without forced logout, per-model state isolation, restart persistence, legacy unscoped errors, explicit recovery without generation, auth/CSRF/Origin boundaries, malformed/downgraded evidence rejection, and two-account rebinding. The Playwright browser suite verifies the corresponding UI states, dialogs, bilingual copy, and zero hidden generation against synthetic fixtures. See [CURRENT_CONTRACT_TESTS.md](CURRENT_CONTRACT_TESTS.md) for the offline verification runners.

上述測試全部使用隔離合成 state 與合成上游，不讀取真實帳戶、不連線 Google，確保離線可重現。

## Official quota observations

The admin **Accounts** page tracks quota snapshots independently per account. **Refresh quota** (or **Refresh all**) makes a read-only Google `GetUsageInfo` request with a 30-second per-account throttle. Passive overview loads do not query Google quota or generate model responses. Optional quota metadata carried on an already validated normal generation response can also populate the account cache; failed or reset turns never publish a quota observation.

- Available and maximum values are shown only when supplied. Remaining percentages are computed only within the same reported budget, never across unknown scopes.
- Google display labels and raw percentages are preserved. Verified `GetUsageInfo` `GxuPool` rows are labelled **Used** (`percentMeaning: "used"`); passive `QuotaInfo.percentage` and unidentified rows retain unspecified percentage meanings.
- Reported `nextRefillTime` is labelled **Next refill**, not a guaranteed full quota reset. Missing quota or refill times remain **not supplied**.
- Observation timestamps and stale/error states remain visible so passive UI refreshes never make an older observation appear newly fetched. Local request counts and routing states are separate from official quota.

`GetUsageInfo` returns repeated field-`3` groups (`GxuPool` rows), each carrying `windowRefreshesAt` (wire field `1`, timestamp), `pctUsed` (wire field `2`, `Float` fraction), `title` (wire field `3`), and `infoIconTooltip` (wire field `4`). The console labels the timestamp **Usage window refreshes / 用量視窗更新時間** (`timestampMeaning: "window_refresh"`), which indicates window rollover rather than a guaranteed full reset to `0%`. Cached entries receive `GxuPool` semantics only when provenance matches `source: "official"`, `provider: "google-robin"`, and a bounded `getUsageInfo.3[index].2[index]` path; malformed rows fail closed with `INVALID_QUOTA_METADATA`.

To generate a client API credential, open **API keys → Create key**. Active keys created on this version remain stored in `0600` private state so the authenticated admin console can copy or reveal them on demand via CSRF-protected `POST /admin/api/keys/:id/reveal` (while passive list reads omit secrets, and legacy hash-only records remain verifiable without exposing a secret). Keys can be revoked individually and remain mandatory on `/v1/*` even when loopback passwordless admin mode is used.
