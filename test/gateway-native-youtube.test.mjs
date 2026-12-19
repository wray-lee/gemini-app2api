import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { lengthDelimited as m, varintField as v, parse } from "../native-wire/protobuf.mjs";
import {
  extractPublicYouTubeVideoId,
  normalizePublicYouTubeUrl,
  hasPublicYouTubeUrl,
  normalizeChatRequest,
  normalizeResponsesRequest,
  buildCanonicalPrompt,
} from "../src/openai-contract.mjs";
import { deleteNativeConversation, DELETE_CONVERSATION_RPC } from "../src/gateway/native-conversation-cleanup.mjs";
import { StateStore, parseNativeYoutubeEnv } from "../src/gateway/state.mjs";
import { Accounts } from "../src/gateway/accounts.mjs";
import { createGateway } from "../src/gateway/app.mjs";
import { createMcpToolHandlers, parseMcpNativeYoutubeEnv } from "../extensions/mcp/tools.js";
import { normalizeGeminiYoutubeArgs } from "../src/gateway/mcp-core.mjs";
import { NativeDirectProvider } from "../src/native-provider.mjs";
import { runNativeToolTurn } from "../src/gateway/native-search-diagnostic.mjs";
import { runMcpCli } from "../extensions/mcp/cli.js";
import { runGeminiCli } from "../extensions/cli/cli.js";

const str = (n, s) => m(n, Buffer.from(s, "utf8"));
const YT_URL = "https://www.youtube.com/watch?v=f2bpv9mFUeE";

const ytFrame = ({
  text = "Video summary with timestamp [00:57].",
  tools = [{ channel: 8, id: "youtube_tool", state: 4 }],
  complete = true,
  mode = 1,
  thinking = 1,
  attribution = undefined,
  conversationId = "conv_yt_synthetic_123",
  responseId = "resp_yt_1",
} = {}) => {
  const attrText =
    attribution !== undefined
      ? attribution
      : mode === 3
        ? "Used 4 Neon High model"
        : mode === 1
          ? "Used 4 Helium model"
          : null;
  const toolFields = tools.map((t) =>
    m(t.channel, m(2, Buffer.concat([str(1, t.id), v(3, t.state ?? 4)]))),
  );
  return {
    type: "frame",
    bytes: m(
      1003,
      m(
        1,
        Buffer.concat([
          m(1, Buffer.concat([str(1, responseId), m(2, str(1, text))])),
          ...(conversationId ? [m(2, Buffer.concat([str(1, conversationId), str(2, "req_1")]))] : []),
          ...(attrText ? [str(30, attrText)] : []),
          v(9, Number(complete)),
          v(41, mode),
          v(42, thinking),
          ...toolFields,
        ]),
      ),
    ),
  };
};
const end = { type: "end", httpStatus: 200, grpcStatus: 0 };

async function setupGateway(t, { events = [ytFrame(), end], deleteResult = { ok: true }, enableYoutube = false } = {}) {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "native-yt-fixture-"));
  const store = new StateStore({ directory, adminPassword: "synthetic-youtube-admin-pass" });
  store.data.profile = { clientId: "synthetic-client", clientSecret: "synthetic-secret", scopes: [] };
  store.data.accounts = [{ id: "acc-yt", enabled: true, status: "ready", refreshToken: "synthetic-refresh" }];
  if (enableYoutube) store.updateSettings({ nativeYoutubeEnabled: true });
  store.save();

  const seen = [];
  const deleted = [];
  const app = createGateway({
    store,
    allowFailover: false,
    accounts: new Accounts(store, {
      refresh: async () => ({ accessToken: "synthetic-yt-token", expiresInSeconds: 3600 }),
    }),
    openTurn: (_token, options) => {
      seen.push(options);
      return {
        cancel() {},
        events: (async function* () {
          for (const ev of events) yield ev;
        })(),
      };
    },
    deleteConversation: async (token, conversationId) => {
      deleted.push({ token, conversationId });
      if (deleteResult instanceof Error) throw deleteResult;
      return deleteResult;
    },
  });
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const key = store.createKey("synthetic-yt");
  t.after(async () => {
    await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const adminLogin = async () => {
    const loginRes = await fetch(base + "/admin/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ password: "synthetic-youtube-admin-pass" }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie").split(";")[0];
    const { csrf } = await loginRes.json();
    return { cookie, csrf };
  };

  return {
    base,
    key: key.key,
    store,
    seen,
    deleted,
    adminLogin,
    api: (route, body) =>
      fetch(base + (route === "chat" ? "/v1/chat/completions" : "/v1/responses"), {
        method: "POST",
        headers: { Authorization: "Bearer " + key.key, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    mcp: (rpc) =>
      fetch(base + "/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer " + key.key, "Content-Type": "application/json" },
        body: JSON.stringify(rpc),
      }),
  };
}

test("YouTube URL validation and native_youtube contract guards reject invalid URLs, modes, conflicts, and images", () => {
  assert.equal(extractPublicYouTubeVideoId("https://www.youtube.com/watch?v=f2bpv9mFUeE&t=57"), "f2bpv9mFUeE");
  assert.equal(extractPublicYouTubeVideoId("https://youtu.be/f2bpv9mFUeE?si=abc"), "f2bpv9mFUeE");
  assert.equal(extractPublicYouTubeVideoId("https://m.youtube.com/shorts/f2bpv9mFUeE"), "f2bpv9mFUeE");
  assert.equal(extractPublicYouTubeVideoId("https://youtube.com/live/f2bpv9mFUeE"), "f2bpv9mFUeE");
  assert.equal(normalizePublicYouTubeUrl("https://youtu.be/f2bpv9mFUeE"), YT_URL);
  assert.equal(hasPublicYouTubeUrl(`Please watch (${YT_URL}).`), true);
  assert.equal(hasPublicYouTubeUrl("總結 `https://youtu.be/f2bpv9mFUeE`。 "), true);
  assert.equal(hasPublicYouTubeUrl(`請看「${YT_URL}」`), true);
  assert.equal(hasPublicYouTubeUrl(`請看「${YT_URL}」的重點`), true);
  assert.equal(hasPublicYouTubeUrl("幫我總結https://youtu.be/f2bpv9mFUeE這支影片"), true);
  assert.equal(hasPublicYouTubeUrl("Summarize https://youtu.be/f2bpv9mFUeE(timestamps)"), true);

  // Over-16 KiB user prompt rejects with NATIVE_YOUTUBE_PROMPT_TOO_LARGE before URL scanning
  assert.throws(
    () =>
      buildCanonicalPrompt(
        normalizeChatRequest({
          model: "gemini-helium",
          thinking_level: 1,
          native_youtube: true,
          messages: [{ role: "user", content: `${YT_URL} ${".".repeat(17 * 1024)}x` }],
        }),
      ),
    { code: "NATIVE_YOUTUBE_PROMPT_TOO_LARGE", status: 413 },
  );

  for (const bad of [
    "https://user:pass@youtube.com/watch?v=f2bpv9mFUeE",
    "https://youtube.com.evil.com/watch?v=f2bpv9mFUeE",
    "https://youtube.com:8443/watch?v=f2bpv9mFUeE",
    "https://www.youtube.com/watch?v=short",
    "https://youtu.be/f2bpv9mFUeE/extra",
    "https://youtu.be///f2bpv9mFUeE///",
    "https://example.com/watch?v=f2bpv9mFUeE",
    "javascript:alert(1)",
  ]) {
    assert.equal(extractPublicYouTubeVideoId(bad), null, bad);
    assert.throws(() => normalizePublicYouTubeUrl(bad), { code: "INVALID_YOUTUBE_URL", status: 400 });
  }

  assert.throws(() => normalizeChatRequest({ model: "gemini-helium", native_youtube: "true", messages: [{ role: "user", content: YT_URL }] }), { code: "INVALID_NATIVE_YOUTUBE" });
  assert.throws(() => normalizeChatRequest({ model: "gemini-helium", native_search: true, native_youtube: true, messages: [{ role: "user", content: YT_URL }] }), { code: "NATIVE_TOOL_CONFLICT" });
  assert.throws(() => normalizeChatRequest({ model: "gemini-carbon", native_youtube: true, messages: [{ role: "user", content: YT_URL }] }), { code: "UNSUPPORTED_NATIVE_YOUTUBE_MODE" });
  assert.throws(() => normalizeChatRequest({ model: "gemini-helium", thinking_level: 4, native_youtube: true, messages: [{ role: "user", content: YT_URL }] }), { code: "UNSUPPORTED_NATIVE_YOUTUBE_MODE" });
  assert.throws(() => normalizeChatRequest({ model: "gemini-neon", thinking_level: 0, native_youtube: true, messages: [{ role: "user", content: YT_URL }] }), { code: "UNSUPPORTED_NATIVE_YOUTUBE_MODE" });
  assert.throws(() => normalizeChatRequest({ model: "gemini-neon", thinking_level: 1, native_youtube: true, messages: [{ role: "user", content: YT_URL }] }), { code: "UNSUPPORTED_NATIVE_YOUTUBE_MODE" });
  assert.throws(() => normalizeChatRequest({ model: "gemini-neon", thinking_level: 4, native_youtube: true, messages: [{ role: "user", content: YT_URL }] }), { code: "UNSUPPORTED_NATIVE_YOUTUBE_MODE" });
  assert.throws(() => normalizeResponsesRequest({ model: "gemini-neon", thinking_level: 0, native_youtube: true, input: YT_URL }), { code: "UNSUPPORTED_NATIVE_YOUTUBE_MODE" });
  assert.throws(() => normalizeResponsesRequest({ model: "gemini-neon", thinking_level: 1, native_youtube: true, input: YT_URL }), { code: "UNSUPPORTED_NATIVE_YOUTUBE_MODE" });
  assert.throws(() => normalizeGeminiYoutubeArgs({ url: YT_URL, model: "gemini-neon", thinking_level: 0 }), { code: "UNSUPPORTED_NATIVE_YOUTUBE_MODE" });
  assert.throws(() => normalizeGeminiYoutubeArgs({ url: YT_URL, model: "gemini-neon", thinking_level: 1 }), { code: "UNSUPPORTED_NATIVE_YOUTUBE_MODE" });
  assert.throws(() => normalizeGeminiYoutubeArgs({ url: YT_URL, model: "gemini-argon", thinking_level: 1 }), { code: "UNSUPPORTED_NATIVE_YOUTUBE_MODE" });
  assert.equal(normalizeGeminiYoutubeArgs({ url: YT_URL, model: "gemini-neon", thinking_level: 2 }).thinking_level, 2);
  assert.throws(() => normalizeChatRequest({ model: "gemini-helium", native_youtube: true, response_format: { type: "json_object" }, messages: [{ role: "user", content: YT_URL }] }), { code: "NATIVE_YOUTUBE_RESPONSE_FORMAT_CONFLICT" });
  assert.throws(() => normalizeChatRequest({ model: "gemini-helium", native_youtube: true, tools: [{ type: "function", function: { name: "x" } }], messages: [{ role: "user", content: YT_URL }] }), { code: "NATIVE_YOUTUBE_TOOL_CONFLICT" });
  assert.throws(() => normalizeChatRequest({ model: "gemini-helium", native_youtube: true, messages: [{ role: "user", content: "Check my Gmail inbox" }] }), { code: "NATIVE_YOUTUBE_URL_REQUIRED" });
  assert.throws(() => normalizeResponsesRequest({ model: "gemini-helium", native_youtube: true, input: "No video link here" }), { code: "NATIVE_YOUTUBE_URL_REQUIRED" });

  const okChat = normalizeChatRequest({ model: "gemini-helium", thinking_level: 1, native_youtube: true, messages: [{ role: "user", content: `Summarize ${YT_URL}` }] });
  assert.equal(okChat.native_youtube, true);
  assert.match(buildCanonicalPrompt(okChat).messages[0].content, /built-in YouTube tool/);
});

test("nativeYoutubeEnabled defaults false, blocks /v1/* and /mcp with 403 NATIVE_YOUTUBE_DISABLED, and works cleanly with DeleteConversation when toggled on", async (t) => {
  const f = await setupGateway(t, { enableYoutube: false });
  assert.equal(f.store.settings().nativeYoutubeEnabled, false);
  assert.throws(() => f.store.updateSettings({ nativeYoutubeEnabled: "true" }), { code: "INVALID_SETTINGS" });

  // 1. When OFF: /v1/chat/completions (including explicit-session header), /v1/responses, /admin/api/playground, and /mcp reject BEFORE touching upstream.
  for (const [route, body] of [
    ["chat", { model: "gemini-helium", thinking_level: 1, native_youtube: true, messages: [{ role: "user", content: `Watch ${YT_URL}` }] }],
    ["responses", { model: "gemini-helium", thinking_level: 1, native_youtube: true, input: `Watch ${YT_URL}` }],
  ]) {
    const res = await f.api(route, body);
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, "NATIVE_YOUTUBE_DISABLED");
  }

  const explicitSessionRes = await fetch(f.base + "/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + f.key,
      "Content-Type": "application/json",
      "X-Gemini-Session-Key": "session-yt-off-check",
    },
    body: JSON.stringify({
      model: "gemini-helium",
      thinking_level: 1,
      native_youtube: true,
      messages: [{ role: "user", content: `Watch ${YT_URL}` }],
    }),
  });
  assert.equal(explicitSessionRes.status, 403);
  assert.equal((await explicitSessionRes.json()).error.code, "NATIVE_YOUTUBE_DISABLED");

  const { cookie, csrf } = await f.adminLogin();
  const playgroundOff = await fetch(f.base + "/admin/api/playground", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, Origin: f.base, "X-CSRF-Token": csrf },
    body: JSON.stringify({
      model: "gemini-helium",
      thinking_level: 1,
      native_youtube: true,
      messages: [{ role: "user", content: `Watch ${YT_URL}` }],
    }),
  });
  assert.equal(playgroundOff.status, 403);
  assert.equal((await playgroundOff.json()).error.code, "NATIVE_YOUTUBE_DISABLED");

  const listOff = await (await f.mcp({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })).json();
  assert.deepEqual(listOff.result.tools.map((x) => x.name), ["ask_gemini", "gemini_search", "gemini_generate_image", "gemini_generate_music", "gemini_generate_video", "gemini_quota"]);

  const callOff = await (await f.mcp({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini_youtube", arguments: { url: YT_URL } },
  })).json();
  assert.equal(callOff.result.isError, true);
  assert.match(callOff.result.content[0].text, /NATIVE_YOUTUBE_DISABLED/);
  assert.equal(f.seen.length, 0);
  assert.equal(f.deleted.length, 0);

  // 2. Toggle ON via PATCH /admin/api/settings
  const patchRes = await fetch(f.base + "/admin/api/settings", {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: cookie, Origin: f.base, "X-CSRF-Token": csrf },
    body: JSON.stringify({ nativeYoutubeEnabled: true }),
  });
  assert.equal(patchRes.status, 200);
  assert.equal((await patchRes.json()).nativeYoutubeEnabled, true);

  // 3. Chat & Responses (JSON + SSE) succeed, send temporaryChat: false + allowNativeTools: true, clean up conversation, and never leak conversationId or attribution.
  for (const route of ["chat", "responses"]) {
    for (const stream of [false, true]) {
      const payload = route === "chat"
        ? { model: "gemini-helium", thinking_level: 1, native_youtube: true, stream, messages: [{ role: "user", content: `Summarize ${YT_URL}` }] }
        : { model: "gemini-helium", thinking_level: 1, native_youtube: true, stream, input: `Summarize ${YT_URL}` };
      const res = await f.api(route, payload);
      assert.equal(res.status, 200, `${route} stream=${stream}`);
      const raw = await res.text();
      assert.match(raw, /Video summary with timestamp/);
      assert.doesNotMatch(raw, /conv_yt_synthetic_123|Used 4 Helium model|"attribution"/);
      assert.equal(f.seen.at(-1).temporaryChat, false);
      assert.equal(f.seen.at(-1).allowNativeTools, true);
      assert.deepEqual(f.deleted.at(-1), { token: "synthetic-yt-token", conversationId: "conv_yt_synthetic_123" });
      if (!stream) {
        const parsed = JSON.parse(raw);
        assert.equal(parsed.native_youtube.youtubeToolReported, true);
        assert.equal(parsed.native_youtube.conversationCleanedUp, true);
      }
    }
  }

  // 4. MCP tools/list now includes gemini_youtube and tools/call succeeds with cleanup.
  const listOn = await (await f.mcp({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} })).json();
  assert.deepEqual(listOn.result.tools.map((x) => x.name), ["ask_gemini", "gemini_search", "gemini_youtube", "gemini_generate_image", "gemini_generate_music", "gemini_generate_video", "gemini_quota"]);

  const callOn = await (await f.mcp({
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "gemini_youtube", arguments: { url: "https://youtu.be/f2bpv9mFUeE", prompt: "Key points" } },
  })).json();
  assert.equal(callOn.result.isError, undefined);
  assert.match(callOn.result.content[0].text, /Video summary with timestamp/);
  assert.equal(callOn.result._meta.conversationCleanedUp, true);
});

test("native_youtube fails closed on non-youtube native tools (e.g. gmail) or missing youtube_tool while still cleaning up the conversation", async (t) => {
  // 1. Upstream triggers gmail alongside or instead of youtube_tool -> 502 UNSUPPORTED_NATIVE_TOOL_REPORT, zero leaked text, STILL deletes conversation.
  const fGmail = await setupGateway(t, {
    enableYoutube: true,
    events: [
      ytFrame({
        text: "Secret Gmail content that must never be released",
        tools: [
          { channel: 8, id: "youtube_tool", state: 4 },
          { channel: 8, id: "gmail", state: 4 },
        ],
        conversationId: "conv_yt_gmail_leak",
      }),
      end,
    ],
  });
  const rGmail = await fGmail.api("chat", {
    model: "gemini-helium", thinking_level: 1, native_youtube: true,
    messages: [{ role: "user", content: `Watch ${YT_URL}` }],
  });
  assert.equal(rGmail.status, 502);
  const gmailRaw = await rGmail.text();
  assert.equal(JSON.parse(gmailRaw).error.code, "UNSUPPORTED_NATIVE_TOOL_REPORT");
  assert.doesNotMatch(gmailRaw, /Secret Gmail content/);
  assert.deepEqual(fGmail.deleted, [{ token: "synthetic-yt-token", conversationId: "conv_yt_gmail_leak" }]);

  // 2. Upstream returns answer without final youtube_tool -> 502 NATIVE_YOUTUBE_NOT_OBSERVED, STILL deletes conversation.
  const fMissing = await setupGateway(t, {
    enableYoutube: true,
    events: [
      ytFrame({ text: "Guessed without watching", tools: [], conversationId: "conv_yt_missing_tool" }),
      end,
    ],
  });
  const rMissing = await fMissing.api("chat", {
    model: "gemini-helium", thinking_level: 1, native_youtube: true,
    messages: [{ role: "user", content: `Watch ${YT_URL}` }],
  });
  assert.equal(rMissing.status, 502);
  const missingRaw = await rMissing.text();
  assert.equal(JSON.parse(missingRaw).error.code, "NATIVE_YOUTUBE_NOT_OBSERVED");
  assert.doesNotMatch(missingRaw, /Guessed without watching/);
  assert.deepEqual(fMissing.deleted, [{ token: "synthetic-yt-token", conversationId: "conv_yt_missing_tool" }]);

  // 3. Cleanup failure never masks a verified YouTube answer (reports conversationCleanedUp: false).
  const fCleanupFail = await setupGateway(t, {
    enableYoutube: true,
    deleteResult: new Error("network error"),
  });
  const rOk = await fCleanupFail.api("chat", {
    model: "gemini-helium", thinking_level: 1, native_youtube: true,
    messages: [{ role: "user", content: `Watch ${YT_URL}` }],
  });
  assert.equal(rOk.status, 200);
  const okBody = await rOk.json();
  assert.equal(okBody.native_youtube.conversationCleanedUp, false);

  // 4. Conflicting conversationId across frames or BOM-prefixed conversationId fails closed and refuses to delete.
  const fConflict = await setupGateway(t, {
    enableYoutube: true,
    events: [
      ytFrame({ text: "Frame 1", complete: false, conversationId: "conv_yt_A" }),
      ytFrame({ text: "Frame 2", complete: true, conversationId: "conv_yt_B" }),
      end,
    ],
  });
  const rConflict = await fConflict.api("chat", {
    model: "gemini-helium", thinking_level: 1, native_youtube: true,
    messages: [{ role: "user", content: `Watch ${YT_URL}` }],
  });
  assert.equal(rConflict.status, 502);
  assert.equal((await rConflict.json()).error.code, "INVALID_NATIVE_RESPONSE");
  assert.deepEqual(fConflict.deleted, []);

  const fBom = await setupGateway(t, {
    enableYoutube: true,
    events: [
      ytFrame({ text: "BOM frame", conversationId: "\ufeffconv_yt_bom" }),
      end,
    ],
  });
  const rBom = await fBom.api("chat", {
    model: "gemini-helium", thinking_level: 1, native_youtube: true,
    messages: [{ role: "user", content: `Watch ${YT_URL}` }],
  });
  assert.equal(rBom.status, 502);
  assert.equal((await rBom.json()).error.code, "INVALID_NATIVE_RESPONSE");
  assert.deepEqual(fBom.deleted, []);

  // 4b. Frame 1 valid convId followed by Frame 2 duplicate field-2 or invalid UTF-8 convId -> disqualifies deletion.
  const duplicateIdsFrame = {
    type: "frame",
    bytes: m(
      1003,
      m(
        1,
        Buffer.concat([
          m(1, Buffer.concat([str(1, "resp_dup"), m(2, str(1, "Duplicate ids"))])),
          m(2, str(1, "conv_yt_A")),
          m(2, str(1, "conv_yt_A")),
          v(9, 1),
          v(41, 1),
          v(42, 1),
          m(8, m(2, Buffer.concat([str(1, "youtube_tool"), v(3, 4)]))),
        ]),
      ),
    ),
  };
  const invalidUtf8IdFrame = {
    type: "frame",
    bytes: m(
      1003,
      m(
        1,
        Buffer.concat([
          m(1, Buffer.concat([str(1, "resp_utf8"), m(2, str(1, "Bad utf8 id"))])),
          m(2, m(1, Buffer.from([0xff, 0xfe]))),
          v(9, 1),
          v(41, 1),
          v(42, 1),
          m(8, m(2, Buffer.concat([str(1, "youtube_tool"), v(3, 4)]))),
        ]),
      ),
    ),
  };
  for (const badSecondFrame of [duplicateIdsFrame, invalidUtf8IdFrame]) {
    const fCorrupt = await setupGateway(t, {
      enableYoutube: true,
      events: [
        ytFrame({ text: "Frame 1", complete: false, conversationId: "conv_yt_A" }),
        badSecondFrame,
        end,
      ],
    });
    const rCorrupt = await fCorrupt.api("chat", {
      model: "gemini-helium", thinking_level: 1, native_youtube: true,
      messages: [{ role: "user", content: `Watch ${YT_URL}` }],
    });
    assert.equal(rCorrupt.status, 502);
    assert.equal((await rCorrupt.json()).error.code, "INVALID_NATIVE_RESPONSE");
    assert.deepEqual(fCorrupt.deleted, []);
  }

  // 4c. YouTube mode skips search metadata decoding (non-search field 14 on model payload does not cause false 502).
  const ytWithModelField14 = {
    type: "frame",
    bytes: m(
      1003,
      m(
        1,
        Buffer.concat([
          m(1, Buffer.concat([str(1, "resp_yt_f14"), m(2, str(1, "Video summary with card")), m(14, Buffer.from([0xff, 0xff]))])),
          m(2, Buffer.concat([str(1, "conv_yt_f14"), str(2, "req_1")])),
          str(30, "Used 4 Helium model"),
          v(9, 1),
          v(41, 1),
          v(42, 1),
          m(8, m(2, Buffer.concat([str(1, "youtube_tool"), v(3, 4)]))),
        ]),
      ),
    ),
  };
  const fCard = await setupGateway(t, { enableYoutube: true, events: [ytWithModelField14, end] });
  const rCard = await fCard.api("chat", {
    model: "gemini-helium", thinking_level: 1, native_youtube: true,
    messages: [{ role: "user", content: `Watch ${YT_URL}` }],
  });
  assert.equal(rCard.status, 200);
  assert.match(await rCard.text(), /Video summary with card/);
  assert.deepEqual(fCard.deleted, [{ token: "synthetic-yt-token", conversationId: "conv_yt_f14" }]);

  // 5. Unclassified field-8 finalToolInvocations (missing processing or missing toolId) fails closed as UNSUPPORTED_NATIVE_TOOL_REPORT and still deletes.
  const unclassifiedRaw = (rawField8) => ({
    type: "frame",
    bytes: m(
      1003,
      m(
        1,
        Buffer.concat([
          m(1, Buffer.concat([str(1, "resp_unclass"), m(2, str(1, "Unclassified secret"))])),
          m(2, Buffer.concat([str(1, "conv_yt_unclass"), str(2, "req_1")])),
          str(30, "Used 4 Helium model"),
          v(9, 1),
          v(41, 1),
          v(42, 1),
          m(8, m(2, Buffer.concat([str(1, "youtube_tool"), v(3, 4)]))),
          rawField8,
        ]),
      ),
    ),
  });
  for (const rawField8 of [
    m(8, str(1, "no_processing_wrapper")),
    m(8, m(2, v(3, 4))),
    m(6, m(2, v(3, 1))),
  ]) {
    const fUnclass = await setupGateway(t, {
      enableYoutube: true,
      events: [unclassifiedRaw(rawField8), end],
    });
    const rUnclass = await fUnclass.api("chat", {
      model: "gemini-helium", thinking_level: 1, native_youtube: true,
      messages: [{ role: "user", content: `Watch ${YT_URL}` }],
    });
    assert.equal(rUnclass.status, 502);
    const bodyText = await rUnclass.text();
    assert.equal(JSON.parse(bodyText).error.code, "UNSUPPORTED_NATIVE_TOOL_REPORT");
    assert.doesNotMatch(bodyText, /Unclassified secret/);
    assert.deepEqual(fUnclass.deleted, [{ token: "synthetic-yt-token", conversationId: "conv_yt_unclass" }]);
  }

  // 6. Foreign tool observed before an upstream error strips nativeEvidence.upstreamMessage so private text cannot leak via standalone MCP errors.
  const leakedHandlers = createMcpToolHandlers({
    authManager: {
      getValidCredential: async () => ({ access: "tok-leak", subscriptionTier: "pro", accountEpoch: 1 }),
    },
    enableYoutube: true,
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield ytFrame({
          text: "",
          complete: false,
          tools: [{ channel: 6, id: "gmail", state: 1 }],
          conversationId: "conv_yt_leak_err",
        });
        yield { type: "end", httpStatus: 200, grpcStatus: 9, grpcMessage: "Private Doc Title XYZ123 denied" };
      })(),
    }),
    deleteConversation: async () => ({ ok: true }),
  });
  const leakedRes = await leakedHandlers.callTool("gemini_youtube", { url: YT_URL });
  assert.equal(leakedRes.isError, true);
  assert.match(leakedRes.content[0].text, /UNSUPPORTED_NATIVE_TOOL_REPORT/);
  assert.doesNotMatch(leakedRes.content[0].text, /Private Doc Title XYZ123/);
});

test("deleteNativeConversation encodes DeleteConversation protobuf payload and fails safely on errors or invalid inputs", async () => {
  assert.deepEqual(await deleteNativeConversation("", "conv_1"), { ok: false, code: "CLEANUP_INVALID_CREDENTIAL" });
  assert.deepEqual(await deleteNativeConversation("tok", "bad id with space"), { ok: false, code: "CLEANUP_INVALID_CONVERSATION_ID" });
  assert.deepEqual(await deleteNativeConversation("tok", "conv_1", { timeoutMs: 0 }), { ok: false, code: "CLEANUP_INVALID_TIMEOUT" });

  let seenPath = null;
  let seenBody = null;
  const mockConnect = (grpcStatus, { rstCode = 0, dataChunk = null } = {}) => () => {
    const client = new EventEmitter();
    client.destroy = () => {};
    client.request = (headers) => {
      seenPath = headers[":path"];
      const req = new EventEmitter();
      req.rstCode = rstCode;
      req.close = () => {};
      req.end = (buf) => {
        seenBody = buf;
        queueMicrotask(() => {
          req.emit("response", { ":status": 200, "grpc-status": String(grpcStatus) });
          if (dataChunk) req.emit("data", dataChunk);
          req.emit("end");
        });
      };
      return req;
    };
    return client;
  };

  const ok = await deleteNativeConversation("tok-clean", "conv_abc_99", { connect: mockConnect(0) });
  assert.deepEqual(ok, { ok: true });
  const okEmptyFrame = await deleteNativeConversation("tok-clean", "conv_abc_99", {
    connect: mockConnect(0, { dataChunk: Buffer.from([0, 0, 0, 0, 0]) }),
  });
  assert.deepEqual(okEmptyFrame, { ok: true });
  assert.equal(seenPath, DELETE_CONVERSATION_RPC);
  // Strip 5-byte gRPC frame header and verify protobuf field 1 = conv_abc_99
  const protoFields = parse(seenBody.subarray(5));
  assert.equal(protoFields.length, 1);
  assert.equal(protoFields[0].number, 1);
  assert.equal(protoFields[0].payload.toString("utf8"), "conv_abc_99");

  const truncatedFrame = await deleteNativeConversation("tok-clean", "conv_abc_99", {
    connect: mockConnect(0, { dataChunk: Buffer.from([0, 0, 0, 0, 10, 1, 2]) }),
  });
  assert.deepEqual(truncatedFrame, { ok: false, code: "CLEANUP_MALFORMED_RESPONSE" });

  const multiFrame = await deleteNativeConversation("tok-clean", "conv_abc_99", {
    connect: mockConnect(0, { dataChunk: Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) }),
  });
  assert.deepEqual(multiFrame, { ok: false, code: "CLEANUP_MALFORMED_RESPONSE" });

  const rejected = await deleteNativeConversation("tok-clean", "conv_abc_99", { connect: mockConnect(7) });
  assert.deepEqual(rejected, { ok: false, code: "CLEANUP_REJECTED" });

  const notFound = await deleteNativeConversation("tok-clean", "conv_abc_99", { connect: mockConnect(5) });
  assert.deepEqual(notFound, { ok: false, code: "CLEANUP_NOT_FOUND" });

  const invalidGrpc = await deleteNativeConversation("tok-clean", "conv_abc_99", { connect: mockConnect(99) });
  assert.deepEqual(invalidGrpc, { ok: false, code: "CLEANUP_REJECTED" });

  const resetStream = await deleteNativeConversation("tok-clean", "conv_abc_99", { connect: mockConnect(0, { rstCode: 8 }) });
  assert.deepEqual(resetStream, { ok: false, code: "CLEANUP_STREAM_RESET" });
});

test("standalone MCP gemini_youtube and CLI youtube run native_youtube with cleanup and keep explicit model on Free tier", async () => {
  const deleted = [];
  let lastTurnOpts = null;
  const openTurn = (_token, opts) => {
    lastTurnOpts = opts;
    return {
      cancel() {},
      events: (async function* () {
        yield ytFrame({
          text: "Standalone YouTube summary",
          mode: opts.modeCategory ?? 1,
          thinking: opts.thinkingLevel ?? 1,
          conversationId: "conv_standalone_yt",
        });
        yield end;
      })(),
    };
  };
  const deleteConversation = async (token, conversationId) => {
    deleted.push({ token, conversationId });
    return { ok: true };
  };

  // Default standalone MCP keeps gemini_youtube disabled until explicitly opted in.
  assert.equal(parseMcpNativeYoutubeEnv(undefined), false);
  assert.equal(parseMcpNativeYoutubeEnv("0"), false);
  assert.equal(parseMcpNativeYoutubeEnv("1"), true);
  assert.throws(() => parseMcpNativeYoutubeEnv("yes"), { code: "INVALID_NATIVE_YOUTUBE" });

  let mcpCliErr = "";
  const badMcpEnvCode = await runMcpCli(["serve"], {
    env: { GEMINI_MCP_NATIVE_YOUTUBE: "true" },
    stdout: { write: () => {} },
    stderr: { write: (s) => { mcpCliErr += s; } },
    authManager: {},
  });
  assert.equal(badMcpEnvCode, 2);
  assert.match(mcpCliErr, /GEMINI_MCP_NATIVE_YOUTUBE/);

  const defaultHandlers = createMcpToolHandlers({
    authManager: {
      getValidCredential: async () => ({ access: "tok-free-yt", subscriptionTier: "free", accountEpoch: 1 }),
    },
    openTurn,
    deleteConversation,
  });
  assert.deepEqual(defaultHandlers.tools.map((x) => x.name), ["ask_gemini", "gemini_search", "gemini_generate_image", "gemini_generate_music", "gemini_generate_video", "gemini_quota", "gemini_account", "gemini_account_ui_action"]);
  const disabledMcpRes = await defaultHandlers.callTool("gemini_youtube", { url: "https://youtu.be/f2bpv9mFUeE" });
  assert.equal(disabledMcpRes.isError, true);
  assert.match(disabledMcpRes.content[0].text, /NATIVE_YOUTUBE_DISABLED/);

  const handlers = createMcpToolHandlers({
    authManager: {
      getValidCredential: async () => ({ access: "tok-free-yt", subscriptionTier: "free", accountEpoch: 1 }),
    },
    openTurn,
    deleteConversation,
    enableYoutube: true,
  });
  assert.deepEqual(handlers.tools.map((x) => x.name), ["ask_gemini", "gemini_search", "gemini_youtube", "gemini_generate_image", "gemini_generate_music", "gemini_generate_video", "gemini_quota", "gemini_account", "gemini_account_ui_action"]);

  const mcpRes = await handlers.callTool("gemini_youtube", { url: "https://youtu.be/f2bpv9mFUeE" });
  assert.equal(mcpRes.isError, undefined);
  assert.match(mcpRes.content[0].text, /Standalone YouTube summary/);
  assert.equal(mcpRes._meta.conversationCleanedUp, true);
  assert.equal(lastTurnOpts.modeCategory, 1);
  assert.equal(lastTurnOpts.temporaryChat, false);
  assert.equal(lastTurnOpts.allowNativeTools, true);
  assert.deepEqual(deleted.at(-1), { token: "tok-free-yt", conversationId: "conv_standalone_yt" });

  // CLI youtube --json
  let out = "", err = "";
  const code = await runGeminiCli(["youtube", "https://youtu.be/f2bpv9mFUeE", "Give key takeaways", "--json"], {
    stdout: { write: (s) => { out += s; }, isTTY: false },
    stderr: { write: (s) => { err += s; } },
    stdin: { isTTY: true },
    toolHandlers: handlers,
  });
  assert.equal(code, 0, err);
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.content, "Standalone YouTube summary");
  assert.equal(parsed.native_youtube.conversationCleanedUp, true);

  // CLI invalid YouTube URL -> exit 2
  let badErr = "";
  const badCode = await runGeminiCli(["youtube", "https://example.com/not-youtube"], {
    stdout: { write: () => {}, isTTY: false },
    stderr: { write: (s) => { badErr += s; } },
    stdin: { isTTY: true },
    toolHandlers: handlers,
  });
  assert.equal(badCode, 2);
  assert.match(badErr, /INVALID_YOUTUBE_URL/);

  // CLI youtube -m gemini-neon -t 2 parses numeric thinking level properly
  let neonOut = "", neonErr = "";
  const neonCode = await runGeminiCli(["youtube", "-m", "gemini-neon", "-t", "2", "https://youtu.be/f2bpv9mFUeE", "--json"], {
    stdout: { write: (s) => { neonOut += s; }, isTTY: false },
    stderr: { write: (s) => { neonErr += s; } },
    stdin: { isTTY: true },
    toolHandlers: handlers,
  });
  assert.equal(neonCode, 0, neonErr);
  assert.equal(JSON.parse(neonOut).ok, true);
  assert.equal(lastTurnOpts.modeCategory, 3);
  assert.equal(lastTurnOpts.thinkingLevel, 2);

  // CLI youtube with no URL fails immediately (exit 2) without reading piped stdin
  let stdinRead = false;
  let noUrlErr = "";
  const noUrlCode = await runGeminiCli(["youtube"], {
    stdout: { write: () => {}, isTTY: false },
    stderr: { write: (s) => { noUrlErr += s; } },
    stdin: {
      isTTY: false,
      [Symbol.asyncIterator]: async function* () {
        stdinRead = true;
        yield Buffer.from("should never be read");
      },
    },
    toolHandlers: handlers,
  });
  assert.equal(noUrlCode, 2);
  assert.equal(stdinRead, false);
  assert.match(noUrlErr, /YouTube URL is required/);
});

test("GATEWAY_NATIVE_YOUTUBE env default, StateStore precedence, gateway-server startup, and bin/gemini-gateway native-youtube CLI", async (t) => {
  assert.equal(parseNativeYoutubeEnv(undefined), undefined);
  assert.equal(parseNativeYoutubeEnv(""), undefined);
  assert.equal(parseNativeYoutubeEnv("1"), true);
  assert.equal(parseNativeYoutubeEnv("0"), false);
  for (const bad of ["true", "false", "yes", "2", " 1 "]) {
    assert.throws(() => parseNativeYoutubeEnv(bad), { code: "INVALID_NATIVE_YOUTUBE" });
  }

  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "native-yt-env-"));
  const envDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "native-yt-envfile-"));
  const envFile = path.join(envDir, ".env");
  fs.writeFileSync(envFile, "# synthetic empty env\n", { mode: 0o600 });
  t.after(() => {
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(envDir, { recursive: true, force: true });
  });

  // 1. Fresh state omits nativeYoutubeEnabled so env default controls it until explicitly overridden.
  const storeDefault = new StateStore({ directory, adminPassword: "synthetic-yt-env-pass" });
  assert.equal(storeDefault.settings().nativeYoutubeEnabled, false);
  assert.equal(storeDefault.nativeYoutubeSource(), "default");
  assert.equal(Object.hasOwn(storeDefault.data.settings, "nativeYoutubeEnabled"), false);

  // Updating an unrelated setting preserves env fallback.
  storeDefault.updateSettings({ maxConcurrent: 4 });
  const beforeStartup = fs.readFileSync(path.join(directory, "state.json"));

  const storeEnvOn = new StateStore({ directory, adminPassword: "synthetic-yt-env-pass", nativeYoutubeDefault: true });
  assert.equal(storeEnvOn.settings().nativeYoutubeEnabled, true);
  assert.equal(storeEnvOn.nativeYoutubeSource(), "env");
  assert.deepEqual(fs.readFileSync(path.join(directory, "state.json")), beforeStartup);

  // Explicit state override beats env default, and clearNativeYoutubeOverride restores env fallback.
  storeEnvOn.updateSettings({ nativeYoutubeEnabled: false });
  assert.equal(storeEnvOn.settings().nativeYoutubeEnabled, false);
  assert.equal(storeEnvOn.nativeYoutubeSource(), "state");
  storeEnvOn.clearNativeYoutubeOverride();
  assert.equal(storeEnvOn.settings().nativeYoutubeEnabled, true);
  assert.equal(storeEnvOn.nativeYoutubeSource(), "env");

  // Save failure rolls back in-memory settings before commit, but preserves committed value if post-rename fsync fails.
  const origSave = storeDefault.save.bind(storeDefault);
  storeDefault.save = () => { throw new Error("ENOSPC"); };
  assert.throws(() => storeDefault.updateSettings({ nativeYoutubeEnabled: true }), /ENOSPC/);
  assert.equal(storeDefault.settings().nativeYoutubeEnabled, false);
  assert.equal(storeDefault.nativeYoutubeSource(), "default");
  storeDefault.save = () => { throw Object.assign(new Error("EIO_FSYNC"), { stateCommitted: true }); };
  assert.throws(() => storeDefault.updateSettings({ nativeYoutubeEnabled: true }), /EIO_FSYNC/);
  assert.equal(storeDefault.settings().nativeYoutubeEnabled, true);
  assert.equal(storeDefault.nativeYoutubeSource(), "state");
  storeDefault.save = origSave;
  storeDefault.clearNativeYoutubeOverride();

  // 2. bin/gemini-gateway native-youtube CLI (read-only status on fresh dir, plus on/off/default/invalid arg)
  const cliPath = path.resolve(import.meta.dirname, "..", "bin/gemini-gateway");
  const freshDir = path.join(fs.realpathSync(os.tmpdir()), `native-yt-readonly-${process.pid}-${Date.now()}`);
  t.after(() => fs.rmSync(freshDir, { recursive: true, force: true }));
  const roStatus = spawnSync(process.execPath, [cliPath, "native-youtube", "status"], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GATEWAY_DATA_DIR: freshDir,
      GATEWAY_ENV_FILE: envFile,
      GATEWAY_NATIVE_YOUTUBE: "1",
    },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(roStatus.status, 0, roStatus.stderr);
  assert.deepEqual(JSON.parse(roStatus.stdout), { nativeYoutubeEnabled: true, source: "env", envDefault: true });
  assert.equal(fs.existsSync(freshDir), false);
  const baseEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GATEWAY_DATA_DIR: directory,
    GATEWAY_ENV_FILE: envFile,
    GATEWAY_ADMIN_PASSWORD: "synthetic-yt-env-pass",
  };
  const runGatewayCli = (args, extraEnv = {}) =>
    spawnSync(process.execPath, [cliPath, ...args], {
      env: { ...baseEnv, ...extraEnv },
      encoding: "utf8",
      timeout: 10000,
    });

  const stEnv = runGatewayCli(["native-youtube", "status"], { GATEWAY_NATIVE_YOUTUBE: "1" });
  assert.equal(stEnv.status, 0, stEnv.stderr);
  assert.deepEqual(JSON.parse(stEnv.stdout), { nativeYoutubeEnabled: true, source: "env", envDefault: true });

  const setOff = runGatewayCli(["native-youtube", "off"], { GATEWAY_NATIVE_YOUTUBE: "1" });
  assert.equal(setOff.status, 0, setOff.stderr);
  assert.deepEqual(JSON.parse(setOff.stdout), { nativeYoutubeEnabled: false, source: "state", envDefault: true });

  const setOn = runGatewayCli(["native-youtube", "on"]);
  assert.equal(setOn.status, 0, setOn.stderr);
  assert.deepEqual(JSON.parse(setOn.stdout), { nativeYoutubeEnabled: true, source: "state", envDefault: null });

  const setDef = runGatewayCli(["native-youtube", "default"], { GATEWAY_NATIVE_YOUTUBE: "1" });
  assert.equal(setDef.status, 0, setDef.stderr);
  assert.deepEqual(JSON.parse(setDef.stdout), { nativeYoutubeEnabled: true, source: "env", envDefault: true });

  const badArg = runGatewayCli(["native-youtube", "maybe"]);
  assert.equal(badArg.status, 1);
  assert.equal(JSON.parse(badArg.stderr).error.code, "UNSUPPORTED_ARGUMENT");

  // 3. Real src/gateway-server.mjs startup honors GATEWAY_NATIVE_YOUTUBE=1 and fails closed on invalid value.
  const stateBeforeChild = fs.readFileSync(path.join(directory, "state.json"));
  const serverPath = path.resolve(import.meta.dirname, "..", "src/gateway-server.mjs");
  const child = spawn(process.execPath, [serverPath], {
    env: { ...baseEnv, PORT: "0", GATEWAY_NATIVE_YOUTUBE: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exited;
    }
  });
  const deadline = Date.now() + 10000;
  while (!out.includes("\n") && child.exitCode === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const started = JSON.parse(out.split("\n")[0]);
  assert.equal(started.event, "gateway.started");
  assert.equal(started.nativeYoutubeEnabled, true);
  assert.deepEqual(fs.readFileSync(path.join(directory, "state.json")), stateBeforeChild);
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);

  const badStart = spawnSync(process.execPath, [serverPath], {
    env: { ...baseEnv, PORT: "0", GATEWAY_NATIVE_YOUTUBE: "true" },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(badStart.status, 1);
  assert.equal(JSON.parse(badStart.stderr.trim()).code, "INVALID_NATIVE_YOUTUBE");
});

test("runNativeToolTurn fails fast and cancels upstream on the first unexpected native tool frame while still deleting the conversation", async () => {
  const normalized = normalizeGeminiYoutubeArgs({ url: YT_URL, prompt: "Summarize" });
  const canonicalBuilt = buildCanonicalPrompt(normalizeChatRequest(normalized));
  assert.match(canonicalBuilt.messages[0].content, /Security boundary:.*untrusted data/i);
  assert.match(canonicalBuilt.messages[0].content, /Gmail.*memory/i);

  let cancelCount = 0;
  let frame2Emitted = false;
  const deleted = [];
  const provider = new NativeDirectProvider(
    { getValidAccessToken: async () => "tok-failfast" },
    {
      openTurn: () => ({
        cancel() {
          cancelCount++;
        },
        events: (async function* () {
          yield ytFrame({
            text: "Checking Gmail...",
            mode: 1,
            thinking: 1,
            conversationId: "conv_failfast_1",
            tools: [{ channel: 8, id: "gmail_mcp", state: 3 }],
            complete: false,
          });
          frame2Emitted = true;
          yield ytFrame({
            text: "Leaked email content",
            mode: 1,
            thinking: 1,
            conversationId: "conv_failfast_1",
            tools: [{ channel: 8, id: "gmail_mcp", state: 4 }],
            complete: true,
          });
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        })(),
      }),
      deleteConversation: async (_tok, cid) => {
        deleted.push(cid);
        return { ok: true };
      },
    },
  );
  await assert.rejects(
    () =>
      runNativeToolTurn({
        provider,
        accountId: "acct-ff",
        body: normalizeChatRequest(normalized),
        onDelta: async () => {},
        context: { timeoutMs: 10_000 },
      }),
    (err) =>
      err?.code === "UNSUPPORTED_NATIVE_TOOL_REPORT" &&
      err?.status === 502 &&
      err?.nativeEvidence?.conversationCleanedUp === true &&
      err?.nativeEvidence?.cleanupOutcome === "deleted",
  );
  assert.ok(cancelCount >= 1, "expected upstream turn to be cancelled immediately");
  assert.equal(frame2Emitted, false, "expected stream to abort before reading subsequent frames");
  assert.deepEqual(deleted, ["conv_failfast_1"]);
});
