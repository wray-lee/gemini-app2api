import test from "node:test";
import assert from "node:assert/strict";
import {
  buildContinuationPlan,
  DEFAULT_CONTINUATION_IDLE_TTL_MS,
  DEFAULT_CONTINUATION_MAX_AGE_MS,
} from "../src/gateway/continuation-cache.mjs";
import { CANONICAL_BUILT, CANONICAL_PROMPT_CHARS, normalizeChatRequest } from "../src/openai-contract.mjs";
import { estimateUsage, measurePromptImagePayload } from "../src/openai-usage.mjs";
import {
  contFrame,
  responseFrame,
  sendChat,
  sendResponses,
  setupPrefixCacheFixture,
  turnFromFrames,
} from "./helpers/prefix-cache-helpers.mjs";

test("multi-turn seed -> delta hit sends only delta with persisted (non-temporary) chat, keeps full prompt_tokens + cached_tokens across Chat/Responses & stream/buffered", async (t) => {
  const f = await setupPrefixCacheFixture(t, { accountCount: 1 });

  const calls = [];
  f.app.provider.openTurn = (_token, opts) => {
    calls.push({
      temporaryChat: opts.temporaryChat,
      hasContinuation: Buffer.isBuffer(opts.continuation),
      wireText: opts.messages[0].content,
    });
    const idx = calls.length;
    return turnFromFrames([
      contFrame("c_conv_alpha", `tok_${idx}`),
      responseFrame(`Reply #${idx}`, { convId: "c_conv_alpha" }),
    ]);
  };

  const bigSystem = "System ledger padding: " + "A".repeat(4000);
  const r1 = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "system", content: bigSystem },
      { role: "user", content: "First question" },
    ],
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-gemini-prefix-cache"), "seed");
  const j1 = await r1.json();
  assert.equal(j1.choices[0].message.content, "Reply #1");
  assert.equal(j1.usage.prompt_tokens_details, undefined);
  assert.equal(calls[0].temporaryChat, false);
  assert.equal(calls[0].hasContinuation, false);
  assert.ok(calls[0].wireText.includes(bigSystem));

  const r2 = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "system", content: bigSystem },
      { role: "user", content: "First question" },
      { role: "assistant", content: "Reply #1" },
      { role: "user", content: "Second question" },
    ],
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-gemini-prefix-cache"), "hit");
  const j2 = await r2.json();
  assert.equal(j2.choices[0].message.content, "Reply #2");
  assert.equal(calls[1].temporaryChat, false);
  assert.equal(calls[1].hasContinuation, true);
  assert.ok(!calls[1].wireText.includes(bigSystem), "Delta wire prompt must NOT resend full system ledger");
  assert.ok(calls[1].wireText.includes("Second question"));
  assert.ok(j2.usage.prompt_tokens > 1100, `Full prompt_tokens preserved for auto-compaction: ${j2.usage.prompt_tokens}`);
  assert.ok(j2.usage.prompt_tokens_details?.cached_tokens > 900, `Expected cached_tokens > 900, got ${j2.usage.prompt_tokens_details?.cached_tokens}`);
  assert.ok(j2.usage.prompt_tokens_details.cached_tokens <= j2.usage.prompt_tokens);

  const r3 = await sendChat(f, {
    model: "gemini-neon",
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: "system", content: bigSystem },
      { role: "user", content: "First question" },
      { role: "assistant", content: "Reply #1" },
      { role: "user", content: "Second question" },
      { role: "assistant", content: "Reply #2" },
      { role: "user", content: "Third question streaming" },
    ],
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("x-gemini-prefix-cache"), "hit");
  assert.match(await r3.text(), /"cached_tokens":\s*[1-9]\d*/);
  assert.equal(calls[2].hasContinuation, true);

  const r4 = await sendResponses(f, {
    model: "gemini-neon",
    instructions: bigSystem,
    input: [
      { role: "user", content: "First question" },
      { role: "assistant", content: "Reply #1" },
      { role: "user", content: "Second question" },
      { role: "assistant", content: "Reply #2" },
      { role: "user", content: "Third question streaming" },
      { role: "assistant", content: "Reply #3" },
      { role: "user", content: "Fourth via Responses API" },
    ],
  });
  assert.equal(r4.status, 200);
  assert.equal(r4.headers.get("x-gemini-prefix-cache"), "hit");
  const j4 = await r4.json();
  assert.ok(j4.usage.input_tokens > 1100);
  assert.ok(j4.usage.input_tokens_details?.cached_tokens > 900);
  assert.equal(f.app.overview().prefixCache.hits, 3);
  assert.ok(f.app.overview().prefixCache.savedWireBytes > 10000);
});

test("store:false no longer bypasses the ephemeral continuation cursor: seed -> delta hit, absent store reuses the same cursor, store:true stays rejected", async (t) => {
  const f = await setupPrefixCacheFixture(t, { accountCount: 1 });

  const calls = [];
  f.app.provider.openTurn = (_token, opts) => {
    const idx = calls.length + 1;
    calls.push({
      temporaryChat: opts.temporaryChat,
      hasContinuation: Buffer.isBuffer(opts.continuation),
      wireText: opts.messages[0].content,
    });
    return turnFromFrames([
      contFrame("c_nostore_1", `tok_${idx}`),
      responseFrame(`No-store reply #${idx}`, { convId: "c_nostore_1" }),
    ]);
  };

  const ledger = "Store:false ledger padding: " + "B".repeat(4000);
  const r1 = await sendChat(f, {
    model: "gemini-neon",
    store: false,
    messages: [
      { role: "system", content: ledger },
      { role: "user", content: "First no-store question" },
    ],
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal(f.app.overview().prefixCache.seeds, 1);
  assert.equal(f.app.overview().prefixCache.bypasses, 0);
  assert.equal(f.app.overview().prefixCache.entries, 1);

  const r2 = await sendChat(f, {
    model: "gemini-neon",
    store: false,
    messages: [
      { role: "system", content: ledger },
      { role: "user", content: "First no-store question" },
      { role: "assistant", content: "No-store reply #1" },
      { role: "user", content: "Second no-store question" },
    ],
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal(calls[1].hasContinuation, true);
  assert.ok(!calls[1].wireText.includes(ledger), "Delta wire prompt must NOT resend the prefix");
  const j2 = await r2.json();
  assert.ok(j2.usage.prompt_tokens > 1100);
  assert.ok(j2.usage.prompt_tokens_details?.cached_tokens > 900);
  assert.equal(f.app.overview().prefixCache.bypasses, 0);

  const r3 = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "system", content: ledger },
      { role: "user", content: "First no-store question" },
      { role: "assistant", content: "No-store reply #1" },
      { role: "user", content: "Second no-store question" },
      { role: "assistant", content: "No-store reply #2" },
      { role: "user", content: "Third question without store" },
    ],
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal(f.app.overview().prefixCache.hits, 2);
  assert.equal(f.app.overview().prefixCache.misses, 0);
  assert.equal(f.app.overview().prefixCache.bypasses, 0);

  const respSeed = await sendResponses(f, {
    model: "gemini-neon",
    store: false,
    instructions: ledger,
    input: [{ role: "user", content: "Responses no-store question" }],
  });
  assert.equal(respSeed.status, 200);
  assert.equal(respSeed.headers.get("x-gemini-prefix-cache"), "seed");
  const respHit = await sendResponses(f, {
    model: "gemini-neon",
    store: false,
    instructions: ledger,
    input: [
      { role: "user", content: "Responses no-store question" },
      { role: "assistant", content: "No-store reply #4" },
      { role: "user", content: "Second responses no-store question" },
    ],
  });
  assert.equal(respHit.status, 200);
  assert.equal(respHit.headers.get("x-gemini-prefix-cache"), "hit");
  assert.ok((await respHit.json()).usage.input_tokens_details?.cached_tokens > 900);
  assert.equal(f.app.overview().prefixCache.bypasses, 0);

  const chatTrue = await sendChat(f, { model: "gemini-neon", store: true, messages: [{ role: "user", content: "Nope" }] });
  assert.equal(chatTrue.status, 400);
  assert.equal((await chatTrue.json()).error.code, "UNSUPPORTED_STORE");
  const respTrue = await sendResponses(f, { model: "gemini-neon", store: true, input: "Nope" });
  assert.equal(respTrue.status, 400);
  assert.equal((await respTrue.json()).error.code, "UNSUPPORTED_STORE");
});

test("parallel same-name prompt tools: content:null normalization, canonical arg key order, reversed call_index+name enrichment, and Tool Protocol Reminder", async (t) => {
  const f = await setupPrefixCacheFixture(t, { accountCount: 1 });

  const tools = [
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, encoding: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
      },
    },
  ];

  const seenWire = [];
  let turnNum = 0;
  f.app.provider.openTurn = (_token, opts) => {
    const n = ++turnNum;
    seenWire.push({ hasCont: Buffer.isBuffer(opts.continuation), text: opts.messages[0].content });
    const body = n === 1
      ? [
          "```tool_call",
          '{"name":"read_file","arguments":{"path":"alpha.txt","encoding":"utf8"}}',
          "```",
          "```tool_call",
          '{"name":"read_file","arguments":{"path":"beta.txt","encoding":"utf8"}}',
          "```",
        ].join("\n")
      : "Both files verified.";
    return turnFromFrames([contFrame("c_tools_1", `tt_${n}`), responseFrame(body, { convId: "c_tools_1" })]);
  };

  const r1 = await sendChat(f, {
    model: "gemini-neon",
    tools,
    messages: [{ role: "user", content: "Read alpha and beta" }],
  });
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  const [c0, c1] = j1.choices[0].message.tool_calls;
  assert.equal((j1.choices[0].message.content ?? "").trim(), "");

  const r2 = await sendChat(f, {
    model: "gemini-neon",
    tools,
    messages: [
      { role: "user", content: "Read alpha and beta" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: c0.id, type: "function", function: { name: "read_file", arguments: '{"encoding":"utf8","path":"alpha.txt"}' } },
          { id: c1.id, type: "function", function: { name: "read_file", arguments: '{"encoding":"utf8","path":"beta.txt"}' } },
        ],
      },
      { role: "tool", tool_call_id: c1.id, content: "BETA_DATA" },
      { role: "tool", tool_call_id: c0.id, content: "ALPHA_DATA" },
    ],
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal(seenWire[1].hasCont, true);
  assert.ok(seenWire[1].text.includes(`"tool_call_id":"${c1.id}","call_index":1,"name":"read_file"`));
  assert.ok(seenWire[1].text.includes(`"tool_call_id":"${c0.id}","call_index":0,"name":"read_file"`));
  assert.ok(seenWire[1].text.includes("[Tool Protocol Reminder]"));

  const r3 = await sendChat(f, {
    model: "gemini-neon",
    tools,
    tool_choice: "none",
    messages: [
      { role: "user", content: "Read alpha and beta" },
      { role: "assistant", content: "", tool_calls: [c0, c1] },
      { role: "tool", tool_call_id: c1.id, content: "BETA_DATA" },
      { role: "tool", tool_call_id: c0.id, content: "ALPHA_DATA" },
      { role: "assistant", content: "Both files verified." },
      { role: "user", content: "Summarize without tools" },
    ],
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("x-gemini-prefix-cache"), "miss");
  assert.equal(seenWire[2].hasCont, false);
});

test("prefix cache hits across tool-call replay when client strips underscores from call_<hex> IDs (OpenClaw strict mode)", async (t) => {
  const f = await setupPrefixCacheFixture(t, { accountCount: 1 });

  const tools = [
    {
      type: "function",
      function: {
        name: "read_file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
      },
    },
  ];
  let turn = 0;
  const seenTurns = [];
  f.app.provider.openTurn = (_token, opts) => {
    const n = ++turn;
    seenTurns.push({
      continued: Boolean(opts.continuation),
      text: opts.messages.map((m) => m.content).join("\n"),
    });
    const text = n === 1
      ? '```tool_call\n{"name":"read_file","arguments":{"path":"README.md"}}\n```'
      : n === 2 ? "Read README cleanly." : "Follow-up after strict replay.";
    return turnFromFrames([contFrame("c_strict_id", `t_${n}`), responseFrame(text, { convId: "c_strict_id" })]);
  };

  const r1 = await sendChat(f, {
    model: "gemini-neon",
    tools,
    messages: [{ role: "user", content: "Inspect README.md" }],
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-gemini-prefix-cache"), "seed");
  const emittedCall = (await r1.json()).choices[0].message.tool_calls[0];
  assert.match(emittedCall.id, /^call_[0-9a-f]{24}$/);

  const strippedId = emittedCall.id.replace("_", "");
  assert.notEqual(strippedId, emittedCall.id);
  const r2 = await sendChat(f, {
    model: "gemini-neon",
    tools,
    messages: [
      { role: "user", content: "Inspect README.md" },
      { role: "assistant", content: null, tool_calls: [{ ...emittedCall, id: strippedId }] },
      { role: "tool", tool_call_id: strippedId, content: "# README contents" },
    ],
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-gemini-prefix-cache"), "hit");
  assert.ok(seenTurns[1].text.includes(`"tool_call_id":"${strippedId}","call_index":0,"name":"read_file"`));

  const r3 = await sendChat(f, {
    model: "gemini-neon",
    tools,
    messages: [
      { role: "user", content: "Inspect README.md" },
      { role: "assistant", content: null, tool_calls: [emittedCall] },
      { role: "tool", tool_call_id: emittedCall.id, content: "# README contents" },
      { role: "assistant", content: "Read README cleanly." },
      { role: "user", content: "Summarize it." },
    ],
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("x-gemini-prefix-cache"), "hit");
  assert.deepEqual(seenTurns.map((x) => x.continued), [false, true, true]);
  assert.equal(f.app.overview().prefixCache.hits, 2);
  assert.equal(f.app.overview().prefixCache.misses, 0);

  const mkCallMsg = (idA, idB, resFirst, resSecond) => [
    { role: "user", content: "Compare two files" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: idA, type: "function", function: { name: "read_file", arguments: '{"path":"A"}' } },
        { id: idB, type: "function", function: { name: "read_file", arguments: '{"path":"B"}' } },
      ],
    },
    { role: "tool", tool_call_id: resFirst, content: "DATA_X" },
    { role: "tool", tool_call_id: resSecond, content: "DATA_Y" },
    { role: "assistant", content: "Compared." },
    { role: "user", content: "Next" },
  ];
  const planA = buildContinuationPlan({ model: "gemini-neon", tools, messages: mkCallMsg("a-b", "ab", "a-b", "ab") });
  const planB = buildContinuationPlan({ model: "gemini-neon", tools, messages: mkCallMsg("a-b", "ab", "ab", "a-b") });
  assert.equal(planA.canHit, true);
  assert.equal(planB.canHit, true);
  assert.notEqual(planA.prefixHash, planB.prefixHash);

  const sameHex = "0123456789abcdef01234567";
  const aliasCollisionPlan = buildContinuationPlan({
    model: "gemini-neon",
    tools,
    messages: [
      { role: "user", content: "Alias collision check" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: `call_${sameHex}`, type: "function", function: { name: "read_file", arguments: '{"path":"A"}' } },
          { id: `call${sameHex}`, type: "function", function: { name: "read_file", arguments: '{"path":"B"}' } },
        ],
      },
      { role: "tool", tool_call_id: `call_${sameHex}`, content: "X" },
      { role: "tool", tool_call_id: `call${sameHex}`, content: "Y" },
    ],
  });
  assert.equal(aliasCollisionPlan.eligible, false);
});

test("gemini-auto (and aliased gemini-helium-low / gemini-flash-lite) supports 1014 prefix cache seed -> hit, temporaryChat policyHash isolation, TTL defaults, and requests[] prefixCacheStatus/prefixCacheBypassReason metadata", async (t) => {
  assert.equal(DEFAULT_CONTINUATION_IDLE_TTL_MS, 60 * 60 * 1000);
  assert.equal(DEFAULT_CONTINUATION_MAX_AGE_MS, 180 * 60 * 1000);

  const f = await setupPrefixCacheFixture(t, { accountCount: 1 });
  const calls = [];
  f.app.provider.openTurn = (_token, opts) => {
    const idx = calls.length + 1;
    calls.push({
      temporaryChat: opts.temporaryChat,
      smartModelSelection: opts.smartModelSelection === true,
      modeCategory: opts.modeCategory,
      thinkingLevel: opts.thinkingLevel,
      hasContinuation: Buffer.isBuffer(opts.continuation),
      wireText: opts.messages[0].content,
    });
    const frameOpts = opts.modeCategory === 1
      ? { convId: "c_auto_1", mode: 1, thinking: opts.thinkingLevel ?? 2, attribution: "Used 4 Hydrogen High model" }
      : { convId: "c_auto_1", mode: 6, thinking: 1, attribution: null };
    return turnFromFrames([contFrame("c_auto_1", `tok_auto_${idx}`), responseFrame(`Auto reply #${idx}`, frameOpts)]);
  };

  const sys = "Auto prefix ledger: " + "X".repeat(3000);
  const r1 = await sendChat(f, {
    model: "gemini-auto",
    messages: [{ role: "system", content: sys }, { role: "user", content: "Auto Q1" }],
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal((await r1.json()).model, "gemini-auto");
  assert.equal(calls[0].temporaryChat, true);
  assert.equal(calls[0].smartModelSelection, true);
  assert.equal(calls[0].modeCategory, null);
  assert.equal(calls[0].thinkingLevel, null);
  assert.equal(calls[0].hasContinuation, false);
  assert.equal(f.app.overview().requests[0].prefixCacheStatus, "seed");
  assert.equal(f.app.overview().requests[0].prefixCacheBypassReason, undefined);

  const r2 = await sendChat(f, {
    model: "gemini-helium-low",
    messages: [
      { role: "system", content: sys },
      { role: "user", content: "Auto Q1" },
      { role: "assistant", content: "Auto reply #1" },
      { role: "user", content: "Auto Q2" },
    ],
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-gemini-prefix-cache"), "hit");
  const j2 = await r2.json();
  assert.equal(j2.model, "gemini-auto");
  assert.ok(j2.usage.prompt_tokens_details?.cached_tokens > 600);
  assert.equal(calls[1].temporaryChat, true);
  assert.equal(calls[1].hasContinuation, true);
  assert.ok(!calls[1].wireText.includes(sys));
  assert.ok(calls[1].wireText.includes("Auto Q2"));
  assert.equal(f.app.overview().requests[0].prefixCacheStatus, "hit");
  assert.equal(f.app.overview().requests[0].prefixCacheBypassReason, undefined);

  const r3 = await sendChat(f, {
    model: "gemini-flash-lite",
    messages: [
      { role: "system", content: sys },
      { role: "user", content: "Auto Q1" },
      { role: "assistant", content: "Auto reply #1" },
      { role: "user", content: "Auto Q2" },
      { role: "assistant", content: "Auto reply #2" },
      { role: "user", content: "Lite Q3" },
    ],
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal((await r3.json()).model, "gemini-auto");
  assert.equal(calls[2].hasContinuation, true);
  assert.equal(f.app.overview().requests[0].prefixCacheStatus, "hit");

  const r3b = await sendChat(f, {
    model: "gemini-helium",
    messages: [
      { role: "system", content: sys },
      { role: "user", content: "Auto Q1" },
      { role: "assistant", content: "Auto reply #1" },
      { role: "user", content: "Auto Q2" },
      { role: "assistant", content: "Auto reply #2" },
      { role: "user", content: "Lite Q3" },
      { role: "assistant", content: "Auto reply #3" },
      { role: "user", content: "Helium Q4" },
    ],
  });
  assert.equal(r3b.status, 200);
  assert.equal(r3b.headers.get("x-gemini-prefix-cache"), "miss");
  assert.equal(calls[3].hasContinuation, false);
  assert.equal(f.app.overview().requests[0].prefixCacheStatus, "miss");

  const r4 = await sendChat(f, {
    model: "gemini-auto",
    messages: [
      { role: "user", content: "Bypass user" },
      { role: "assistant", content: "Trailing assistant" },
    ],
  });
  assert.equal(r4.status, 200);
  assert.equal(r4.headers.get("x-gemini-prefix-cache"), "bypass");
  assert.equal(f.app.overview().requests[0].prefixCacheStatus, "bypass");
  assert.equal(f.app.overview().requests[0].prefixCacheBypassReason, "trailing_assistant");

  await f.admin("settings", { method: "PATCH", body: { prefixCacheEnabled: false } });
  const r5 = await sendChat(f, {
    model: "gemini-auto",
    messages: [{ role: "user", content: "Disabled turn" }],
  });
  assert.equal(r5.status, 200);
  assert.equal(f.app.overview().requests[0].prefixCacheStatus, "disabled");
  assert.equal(f.app.overview().requests[0].prefixCacheBypassReason, undefined);
});

test("CJK UTF-8 byte usage parity across estimateUsage, CANONICAL_PROMPT_CHARS, continuation-cache, Chat, and Anthropic hits", async (t) => {
  const cjk3500 = "漢".repeat(3500); // 10,500 UTF-8 bytes
  const ascii3500 = "x".repeat(3500);
  const cjkUsage = estimateUsage({
    promptChars: Buffer.byteLength(cjk3500, "utf8"),
    outputBytes: Buffer.byteLength(cjk3500, "utf8"),
  });
  assert.equal(cjkUsage.prompt_tokens, 3000);
  assert.equal(cjkUsage.completion_tokens, 3000);
  assert.equal(cjkUsage.estimated, true);

  const asciiUsage = estimateUsage({
    promptChars: Buffer.byteLength(ascii3500, "utf8"),
    outputBytes: Buffer.byteLength(ascii3500, "utf8"),
  });
  assert.equal(asciiUsage.prompt_tokens, 1000);
  assert.equal(asciiUsage.completion_tokens, 1000);

  const unicodeUrl = "https://example.com/圖片.png";
  assert.deepEqual(
    measurePromptImagePayload({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: unicodeUrl } }] }] }),
    { imageCount: 1, imageUrlChars: Buffer.byteLength(unicodeUrl, "utf8") },
  );

  const cjkSystem = "中文系統背景".repeat(400); // 2,400 CJK chars = 7,200 UTF-8 bytes
  const cjkDelta = "新的中文提問".repeat(200);  // 1,200 CJK chars = 3,600 UTF-8 bytes
  const cjkReply = "中文模型回覆".repeat(200);  // 1,200 CJK chars = 3,600 UTF-8 bytes
  const canonical = normalizeChatRequest({
    model: "gemini-neon",
    messages: [
      { role: "system", content: cjkSystem },
      { role: "user", content: "第一題" },
      { role: "assistant", content: cjkReply },
      { role: "user", content: cjkDelta },
    ],
  });
  const builtPrompt = canonical[CANONICAL_BUILT].messages[0].content;
  assert.equal(canonical[CANONICAL_PROMPT_CHARS], Buffer.byteLength(builtPrompt, "utf8"));
  assert.ok(canonical[CANONICAL_PROMPT_CHARS] > builtPrompt.length * 2);

  const plan = buildContinuationPlan(canonical);
  assert.equal(plan.canHit, true);
  assert.equal(plan.fullPromptChars, Buffer.byteLength(builtPrompt, "utf8"));
  assert.equal(plan.deltaPromptChars, Buffer.byteLength(plan.deltaPrompt, "utf8"));
  assert.ok(plan.fullPromptChars > plan.deltaPromptChars && plan.deltaPromptChars > 3600);

  const f = await setupPrefixCacheFixture(t, { accountCount: 1 });
  let turnSeq = 0;
  f.app.provider.openTurn = () => {
    turnSeq++;
    return turnFromFrames([
      contFrame("c_cjk_hit", `tok_cjk_${turnSeq}`),
      responseFrame(cjkReply, { convId: "c_cjk_hit" }),
    ]);
  };

  // Chat seed -> CJK hit: cached_tokens < prompt_tokens (never clamped to prompt_tokens)
  const chatSeed = await sendChat(f, {
    model: "gemini-neon",
    messages: [{ role: "system", content: cjkSystem }, { role: "user", content: "第一題" }],
  });
  assert.equal(chatSeed.status, 200);
  assert.equal(chatSeed.headers.get("x-gemini-prefix-cache"), "seed");
  const chatHit = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "system", content: cjkSystem },
      { role: "user", content: "第一題" },
      { role: "assistant", content: cjkReply },
      { role: "user", content: cjkDelta },
    ],
  });
  assert.equal(chatHit.status, 200);
  assert.equal(chatHit.headers.get("x-gemini-prefix-cache"), "hit");
  const chatJson = await chatHit.json();
  assert.equal(chatJson.usage.prompt_tokens, Math.ceil(plan.fullPromptChars / 3.5));
  assert.equal(chatJson.usage.completion_tokens, Math.ceil(Buffer.byteLength(cjkReply, "utf8") / 3.5));
  assert.ok(chatJson.usage.prompt_tokens_details.cached_tokens > 2000);
  assert.ok(chatJson.usage.prompt_tokens_details.cached_tokens < chatJson.usage.prompt_tokens);

  // Anthropic /v1/messages CJK seed -> hit: input_tokens stays > 0 (never clamped to 0)
  const sendAnth = (body) =>
    fetch(`${f.base}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": f.key.key },
      body: JSON.stringify(body),
    });
  const anthSeed = await sendAnth({
    model: "claude-sonnet-4-5-20250929",
    max_tokens: 1024,
    system: cjkSystem,
    messages: [{ role: "user", content: "第二對話第一題" }],
  });
  assert.equal(anthSeed.status, 200);
  assert.equal(anthSeed.headers.get("x-gemini-prefix-cache"), "seed");
  const anthHit = await sendAnth({
    model: "claude-sonnet-4-5-20250929",
    max_tokens: 1024,
    system: cjkSystem,
    messages: [
      { role: "user", content: "第二對話第一題" },
      { role: "assistant", content: cjkReply },
      { role: "user", content: cjkDelta },
    ],
  });
  assert.equal(anthHit.status, 200);
  assert.equal(anthHit.headers.get("x-gemini-prefix-cache"), "hit");
  const anthJson = await anthHit.json();
  assert.ok(anthJson.usage.cache_read_input_tokens > 2000);
  assert.ok(anthJson.usage.input_tokens >= Math.floor(Buffer.byteLength(cjkDelta, "utf8") / 3.5));
  assert.equal(anthJson.usage.output_tokens, Math.ceil(Buffer.byteLength(cjkReply, "utf8") / 3.5));
});
