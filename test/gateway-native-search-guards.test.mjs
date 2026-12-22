import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  lengthDelimited as m,
  varintField as v,
  parse,
} from "../native-wire/protobuf.mjs";
import { buildConsumerToolInitial } from "../native-wire/consumer-tool-codec.mjs";
import {
  normalizeChatRequest,
  normalizeResponsesRequest,
  buildCanonicalPrompt,
  PROMPT_MAX_BYTES,
  DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES,
  NATIVE_YOUTUBE_PROMPT_MAX_BYTES,
  resolveNativeSearchMaxPromptBytes,
} from "../src/openai-contract.mjs";
import { runNativeSearchDiagnostic } from "../src/gateway/native-search-diagnostic.mjs";
import {
  mapNativeSearchAnnotations,
  extractNativeSearchSources,
} from "../src/gateway/native-search-citations.mjs";
import { NativeDirectProvider } from "../src/native-provider.mjs";
import {
  TINY_PNG,
  str,
  citationMsg,
  webSourceMsg,
  frame,
  end,
  setupNativeSearchGateway,
  makeSearchBody,
  parseSseEvents,
} from "./helpers/native-search-helpers.mjs";

test("Search always runs as Auto, named model or not; ordinary model identity cannot silently change", async (t) => {
  const f = await setupNativeSearchGateway(t, [frame({ mode: 6, thinking: 1, attribution: "Used auto model selection" }), end]);
  for (const api of ["chat", "responses"]) {
    for (const stream of [false, true]) {
      const r = await f.request(api, makeSearchBody(api, stream, { model: stream ? "gemini-auto" : undefined, thinking_level: undefined }));
      const raw = await r.text();
      assert.equal(r.status, 200, raw.slice(0, 180));
      assert.match(raw, /"model":"gemini-auto"/);
      assert.match(raw, /"googleToolReported":true/);
      const o = f.seen.at(-1);
      assert.equal(o.modeCategory, null);
      assert.equal(o.thinkingLevel, null);
      assert.equal(o.smartModelSelection, true);
      assert.equal(o.temporaryChat, true);
    }
  }
  const account = f.store.data.accounts[0];
  const verified = { state: "verified", mode: 3, attributionVerified: true, checkedAt: Date.now() };
  account.providerStates = { "gemini-neon": verified };
  const named = await f.request("chat", makeSearchBody("chat", false, { model: "gemini-neon" }));
  assert.equal(named.status, 200);
  assert.equal((await named.json()).model, "gemini-auto");
  assert.deepEqual(account.providerStates["gemini-neon"], verified);

  f.setEvents([frame({ mode: 6, thinking: 1, tool: null, attribution: "Used auto model selection" }), end]);
  const changed = await f.request("chat", { model: "gemini-neon", messages: [{ role: "user", content: "plain" }] });
  assert.equal(changed.status, 502);
  assert.equal((await changed.json()).error.code, "MODEL_DOWNGRADE_REJECTED");

  for (const extra of [{ tool: "gmail" }, { tool: null }, { mode: 0 }, { clientExtra: [v(11, 1)] }]) {
    f.setEvents([frame({ mode: 6, thinking: 1, ...extra }), end]);
    const res = await f.request("chat", makeSearchBody("chat", false, { model: "gemini-auto" }));
    assert.equal(res.status, 502);
    assert.doesNotMatch(await res.text(), /Final source/);
  }
});

test("native opt-in rejects mixed tools/history, invalid modes/types and oversize before transport", async (t) => {
  const f = await setupNativeSearchGateway(t);
  for (const extra of [
    { native_search: "true" },
    { model: "gemini-carbon" },
    { model: "gemini-flash-lite", thinking_level: 3 },
    { model: "gemini-helium", thinking_level: 3 },
    { thinking_level: 3 },
    { tool_choice: "none" },
    { parallel_tool_calls: false },
    { tools: [{ type: "function", function: { name: "x" } }] },
    { messages: [{ role: "tool", tool_call_id: "x", content: "x" }] },
    { messages: [{ role: "user", content: "x".repeat(16384) }] },
  ]) {
    const r = await f.request("chat", makeSearchBody("chat", false, extra));
    assert.ok(r.status >= 400 && r.status < 500);
    await r.text();
  }
  assert.equal(f.seen.length, 0);
  assert.throws(() => normalizeResponsesRequest({ input: "q", native_search: true, tools: [{ type: "web_search" }] }));
  assert.throws(() =>
    normalizeResponsesRequest({
      native_search: true,
      input: [
        { type: "function_call", name: "x", call_id: "call_x", arguments: "{}" },
        { type: "function_call_output", call_id: "call_x", output: "x" },
      ],
    }),
  );
});

test("ordinary/default false requests retain original prompt and do not request native permission", async (t) => {
  const payload = { messages: [{ role: "user", content: "plain" }] };
  assert.deepEqual(normalizeChatRequest({ ...payload, native_search: false }), normalizeChatRequest(payload));
  assert.deepEqual(
    buildCanonicalPrompt(normalizeChatRequest({ ...payload, native_search: false })),
    buildCanonicalPrompt(normalizeChatRequest(payload)),
  );
  const f = await setupNativeSearchGateway(t, [frame({ tool: null }), end]);
  const r = await f.request("chat", { ...payload, native_search: false });
  assert.equal(r.status, 200);
  assert.equal(f.seen[0].allowNativeTools, undefined);
  assert.equal((await r.json()).native_search, undefined);
});

test("missing Google evidence, other tools and reset/permission failures withhold success JSON and SSE", async (t) => {
  const cases = [
    [[frame({ tool: null }), end], "NATIVE_SEARCH_NOT_OBSERVED"],
    [[frame({ tool: "other-private-tool" }), end], "UNSUPPORTED_NATIVE_TOOL_REPORT"],
    [[frame(), Object.assign(Error("private"), { code: "NATIVE_STREAM_RESET" })], "NATIVE_STREAM_RESET"],
    [[frame(), { ...end, grpcStatus: 9 }], "NATIVE_PRECONDITION_REQUIRED"],
  ];
  const f = await setupNativeSearchGateway(t);
  for (const [events, code] of cases) {
    f.setEvents(events);
    for (const api of ["chat", "responses"]) {
      f.resetSeen();
      const r = await f.request(api, makeSearchBody(api, true));
      assert.equal(r.status, 502);
      assert.match(r.headers.get("content-type"), /application\/json/);
      const raw = await r.text();
      assert.equal(JSON.parse(raw).error.code, code);
      assert.doesNotMatch(raw, /Final source|other-private-tool|googleToolReported|response\.completed|data:/);
      assert.equal(f.seen.length, 1);
    }
  }
});

test("duplicate webSources and metadata frames apply deny-wins for forceAccount URLs across citations, sources, and titles", async (t) => {
  const secretUrl = "https://private-dup.example.org/item";
  const secretTitle = "Account Bound Title";
  const unitCases = [
    {
      lastTextFrameIndex: 2,
      citations: [{ frameIndex: 2, link: secretUrl, startIndex: 0, endIndex: 5, title: secretTitle }],
      webSources: [
        { frameIndex: 2, url: secretUrl, sourceTitle: secretTitle, forceAccount: false },
        { frameIndex: 2, url: secretUrl, sourceTitle: secretTitle, forceAccount: true },
      ],
    },
    {
      lastTextFrameIndex: 2,
      citations: [{ frameIndex: 2, link: secretUrl, startIndex: 0, endIndex: 5, untrustedHtmlTitle: `<b>${secretTitle}</b>` }],
      webSources: [
        { frameIndex: 2, url: secretUrl, sourceTitle: secretTitle, forceAccount: true },
        { frameIndex: 2, url: secretUrl, sourceTitle: secretTitle },
      ],
    },
    {
      lastTextFrameIndex: 2,
      citations: [{ frameIndex: 2, link: secretUrl, startIndex: 0, endIndex: 5 }],
      webSources: [
        { frameIndex: 1, url: secretUrl, sourceTitle: secretTitle, forceAccount: true },
        { frameIndex: 2, url: secretUrl, sourceTitle: secretTitle, forceAccount: false },
      ],
    },
  ];
  for (const report of unitCases) {
    assert.deepEqual(mapNativeSearchAnnotations("Hello world", report), []);
    assert.deepEqual(extractNativeSearchSources(report), []);
  }

  const eventSets = [
    [
      frame({
        text: "Answer text",
        complete: true,
        modelExtra: [
          citationMsg({ url: secretUrl, start: 0, end: 6, title: secretTitle }),
          webSourceMsg({ url: secretUrl, sourceTitle: secretTitle, forceAccount: false }),
          webSourceMsg({ url: secretUrl, sourceTitle: secretTitle, forceAccount: true }),
        ],
      }),
      end,
    ],
    [
      frame({
        text: "Answer text",
        complete: true,
        modelExtra: [
          citationMsg({ url: secretUrl, start: 0, end: 6, title: secretTitle }),
          webSourceMsg({ url: secretUrl, sourceTitle: secretTitle, forceAccount: true }),
          webSourceMsg({ url: secretUrl, sourceTitle: secretTitle, forceAccount: false }),
        ],
      }),
      end,
    ],
    [
      frame({
        text: "Answer text",
        complete: false,
        modelExtra: [
          citationMsg({ url: secretUrl, start: 0, end: 6, title: secretTitle }),
          webSourceMsg({ url: secretUrl, sourceTitle: secretTitle, forceAccount: false }),
        ],
      }),
      {
        type: "frame",
        bytes: m(
          1003,
          m(1, Buffer.concat([
            m(1, Buffer.concat([str(1, "synthetic-response"), webSourceMsg({ url: secretUrl, sourceTitle: secretTitle, forceAccount: true })])),
            str(30, "Used 4 Neon High model"),
            v(9, 1),
            v(41, 3),
            v(42, 2),
          ])),
        ),
      },
      end,
    ],
  ];

  const f = await setupNativeSearchGateway(t);
  for (const events of eventSets) {
    f.setEvents(events);
    for (const kind of ["chat", "responses"]) {
      const r = await f.request(kind, makeSearchBody(kind, false));
      assert.equal(r.status, 200);
      const data = await r.json();
      assert.equal(data.native_search.mappedAnnotationCount, 0);
      assert.deepEqual(data.native_search.sources, []);
      assert.equal(data.native_search.sourceFormat, "answer_text; no_public_web_annotations");
      if (kind === "chat") assert.equal(data.choices[0].message.annotations, undefined);
      else assert.deepEqual(data.output[0].content[0].annotations, []);
      assert.doesNotMatch(JSON.stringify(data), /private-dup\.example\.org|Account Bound Title/);
    }
  }
});

test("canonical URL identity enforces forceAccount exclusion, source title lookup, trailing-dot/credentialed URLs, and host/port dedup", async (t) => {
  const answer = "Root https://example.org:443/ and distinct case.";
  const report = {
    lastTextFrameIndex: 1,
    citations: [
      { frameIndex: 1, link: "https://EXAMPLE.org/private", startIndex: 0, endIndex: 4, title: "Bypass Case" },
      { frameIndex: 1, link: "https://example.org:443/private", startIndex: 0, endIndex: 4, title: "Bypass Port" },
      { frameIndex: 1, link: "https://EXAMPLE.org/private#frag", startIndex: 0, endIndex: 4, title: "Bypass Hash" },
      { frameIndex: 1, link: "https://example.org:443/", startIndex: 5, endIndex: 5 + "https://example.org:443/".length },
      { frameIndex: 1, link: "http://EXAMPLE.ORG/guide", startIndex: 0, endIndex: 4 },
      { frameIndex: 1, link: "https://example.org/Private", startIndex: 0, endIndex: 4, title: "Public Case Path" },
    ],
    webSources: [
      { frameIndex: 1, url: "https://example.org/private", sourceTitle: "Secret", forceAccount: true },
      { frameIndex: 1, url: "https://EXAMPLE.org", sourceTitle: "Canonical Root" },
      { frameIndex: 1, url: "http://example.org:80/guide", sourceTitle: "HTTP Guide" },
    ],
  };

  assert.deepEqual(
    mapNativeSearchAnnotations(answer, report).map((item) => ({ url: item.url, title: item.title })),
    [
      { url: "https://example.org:443/", title: "Canonical Root" },
      { url: "http://EXAMPLE.ORG/guide", title: "HTTP Guide" },
      { url: "https://example.org/Private", title: "Public Case Path" },
    ],
  );
  assert.deepEqual(extractNativeSearchSources(report), [
    { url: "https://example.org:443/", title: "Canonical Root" },
    { url: "http://EXAMPLE.ORG/guide", title: "HTTP Guide" },
    { url: "https://example.org/Private", title: "Public Case Path" },
  ]);

  const f = await setupNativeSearchGateway(t, [
    frame({
      text: "Check docs.",
      tool: "google",
      modelExtra: [
        citationMsg({ url: "https://EXAMPLE.org/private#s1", start: 0, end: 5, title: "Secret Cite" }),
        citationMsg({ url: "https://example.org:443/", start: 6, end: 10 }),
        webSourceMsg({ url: "https://example.org/private", sourceTitle: "Secret", forceAccount: true }),
        webSourceMsg({ url: "https://EXAMPLE.org", sourceTitle: "Canonical Root" }),
      ],
    }),
    end,
  ]);
  for (const kind of ["chat", "responses"]) {
    const r = await f.request(kind, makeSearchBody(kind, false));
    assert.equal(r.status, 200);
    const data = await r.json();
    assert.deepEqual(data.native_search.sources, [{ url: "https://example.org:443/", title: "Canonical Root" }]);
    assert.doesNotMatch(JSON.stringify(data), /private|Secret/);
  }

  // Decoder-through-HTTP trailing-dot & cross-frame deny-wins across Chat/Responses JSON/SSE
  f.setEvents([
    frame({
      text: "draft",
      modelExtra: [webSourceMsg({ url: "https://example.org./cross-frame-private", sourceTitle: "Cross Frame Secret", forceAccount: true })],
    }),
    frame({
      text: "Secret and Public docs.",
      tool: "google",
      modelExtra: [
        citationMsg({ url: "https://example.org/private", start: 0, end: 6, title: "Secret Trailing Dot Citation" }),
        citationMsg({ url: "https://example.org/cross-frame-private", start: 0, end: 6, title: "Secret Cross Frame Citation" }),
        citationMsg({ url: "https://docs.example.org/public", start: 11, end: 17, title: "Public Doc" }),
        webSourceMsg({ url: "https://example.org./private", sourceTitle: "Private Trailing Dot Source", forceAccount: true }),
        webSourceMsg({ url: "https://docs.example.org/public", sourceTitle: "Public Doc", forceAccount: false }),
      ],
    }),
    end,
  ]);
  for (const kind of ["chat", "responses"]) {
    for (const stream of [false, true]) {
      const res = await f.request(kind, makeSearchBody(kind, stream));
      assert.equal(res.status, 200);
      const raw = await res.text();
      assert.doesNotMatch(raw, /example\.org\/private|cross-frame-private|Secret Trailing Dot|Secret Cross Frame|Private Trailing Dot/);
      if (!stream) {
        assert.deepEqual(JSON.parse(raw).native_search.sources, [{ url: "https://docs.example.org/public", title: "Public Doc" }]);
      } else if (kind === "chat") {
        const finishChunk = parseSseEvents(raw).find((x) => x.choices[0]?.finish_reason === "stop");
        assert.deepEqual(finishChunk.native_search.sources, [{ url: "https://docs.example.org/public", title: "Public Doc" }]);
      } else {
        const completed = parseSseEvents(raw).at(-1);
        assert.deepEqual(completed.response.native_search.sources, [{ url: "https://docs.example.org/public", title: "Public Doc" }]);
      }
    }
  }
});

test("native_search supports static user images across Chat/Responses JSON/SSE with wire encoding, blobCache reuse, remote opt-in, 16 KiB cap, stale-blob retry, and fail-closed evidence", async (t) => {
  const JPEG = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDi6KKK+ZP3E//Z", "base64");
  const WEBP = Buffer.from("UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=", "base64");
  const pngUrl = `data:image/png;base64,${TINY_PNG.toString("base64")}`;
  const jpegUrl = `data:image/jpeg;base64,${JPEG.toString("base64")}`;
  const fieldOf = (bytes, n) => parse(bytes).find((x) => x.number === n)?.payload;

  let uploadCalls = 0, downloadCalls = 0, openCalls = 0;
  let nextOpenHandler = null;
  let nextDownloadImage = { data: TINY_PNG, mimeType: "image/png", width: 1, height: 1 };
  const f = await setupNativeSearchGateway(t, {
    downloadImages: async (imgs) => {
      downloadCalls++;
      return imgs.map((img) => (img.url ? { ...nextDownloadImage } : img));
    },
    uploadImages: async (_token, imgs) => imgs.map((img) => ({ blobId: `search_blob_${++uploadCalls}`, mimeType: img.mimeType })),
    openTurn: (_token, options) => {
      openCalls++;
      const wire = buildConsumerToolInitial({
        userText: options.messages[0].content,
        images: options.images,
        modeCategory: options.modeCategory,
        thinkingLevel: options.thinkingLevel,
        smartModelSelection: options.smartModelSelection,
        temporaryChat: options.temporaryChat,
        allowNativeTools: options.allowNativeTools,
        nativeToolMode: options.nativeToolMode,
      });
      const template = fieldOf(fieldOf(fieldOf(wire, 1000), 1001), 1);
      assert.deepEqual(fieldOf(template, 15), Buffer.from([0]), "native tools must encode disableNativeTools=0 on wire");
      const encodedAtts = parse(fieldOf(template, 1)).filter((x) => x.number === 3);
      assert.equal(encodedAtts.length, options.images.length);
      encodedAtts.forEach((att, idx) => {
        const blob = fieldOf(att.payload, 1);
        assert.equal(fieldOf(blob, 1).toString(), options.images[idx].blobId);
        assert.equal(fieldOf(blob, 3).toString(), options.images[idx].mimeType);
      });
      if (nextOpenHandler) return nextOpenHandler(options);
      const citeMeta = [
        citationMsg({ url: "https://docs.example.org/img-search", start: 0, end: 11, title: "Image Search Doc" }),
        webSourceMsg({ url: "https://docs.example.org/img-search", sourceTitle: "Image Search Doc", forceAccount: false }),
      ];
      return {
        cancel() {},
        events: (async function* () {
          yield frame({ text: "Found match from image search.", mode: 6, thinking: 1, attribution: "Used auto model selection", modelExtra: citeMeta });
          yield end;
        })(),
      };
    },
  });

  // 1. Chat JSON with 2 static images (PNG + JPEG)
  const r1 = await f.request("chat", {
    model: "gemini-neon",
    reasoning_effort: "low",
    native_search: true,
    messages: [{ role: "user", content: [{ type: "text", text: "Identify these two images via search" }, { type: "image_url", image_url: { url: pngUrl } }, { type: "image_url", image_url: { url: jpegUrl } }] }],
  });
  assert.equal(r1.status, 200);
  const d1 = await r1.json();
  assert.equal(d1.native_search.googleToolReported, true);
  assert.equal(d1.native_search.mappedAnnotationCount, 1);
  assert.equal(d1.choices[0].message.annotations[0].url_citation.url, "https://docs.example.org/img-search");
  assert.ok(d1.usage.prompt_tokens >= 2 * 258, "prompt_tokens must include 258 per image");
  assert.equal(uploadCalls, 2);
  assert.equal(f.seen.at(-1).allowNativeTools, true);
  assert.equal(f.seen.at(-1).nativeToolMode, "google");
  assert.equal(f.seen.at(-1).temporaryChat, true);
  assert.deepEqual(f.seen.at(-1).images, [{ blobId: "search_blob_1", mimeType: "image/png" }, { blobId: "search_blob_2", mimeType: "image/jpeg" }]);
  assert.match(f.seen.at(-1).messages[0].content, /Google Search[\s\S]*image-1\.png[\s\S]*image-2\.jpg/);

  // 2. Responses SSE with same PNG reuses per-account blobCache
  const r2 = await f.request("responses", {
    model: "gemini-helium",
    reasoning: { effort: "low" },
    native_search: true,
    stream: true,
    input: [{ role: "user", content: [{ type: "input_text", text: "Search for this PNG" }, { type: "input_image", image_url: pngUrl }] }],
  });
  assert.equal(r2.status, 200);
  assert.match(await r2.text(), /response\.output_text\.annotation\.added/);
  assert.equal(uploadCalls, 2, "must reuse cached blob on same account instead of re-uploading");
  assert.deepEqual(f.seen.at(-1).images, [{ blobId: "search_blob_1", mimeType: "image/png" }]);

  // 3. Stale cached blob retries ONCE with fresh upload and resets diagnosticTransport counters
  let staleAttempts = 0;
  nextOpenHandler = () => {
    staleAttempts++;
    if (staleAttempts === 1) return { cancel() {}, events: (async function* () { yield { type: "end", httpStatus: 400, grpcStatus: 3 }; })() };
    return { cancel() {}, events: (async function* () { yield frame({ text: "Recovered after stale blob.", mode: 3, thinking: 1, attribution: "Used 4 Neon model" }); yield end; })() };
  };
  const rStale = await f.request("chat", {
    model: "gemini-neon",
    thinking_level: 1,
    native_search: true,
    messages: [{ role: "user", content: [{ type: "text", text: "Retry stale blob" }, { type: "image_url", image_url: { url: pngUrl } }] }],
  });
  nextOpenHandler = null;
  assert.equal(rStale.status, 200);
  const dStale = await rStale.json();
  assert.equal(staleAttempts, 2);
  assert.equal(uploadCalls, 3, "evicted stale blob must be re-uploaded once");
  assert.equal(dStale.native_search.googleFinalInvocationCount, 1, "diagnostic counters must reset cleanly between retries");
  assert.deepEqual(f.seen.at(-1).images, [{ blobId: "search_blob_3", mimeType: "image/png" }]);

  // 4 & 4b. Missing Google evidence & diagnostic frame rejection fail closed (502) in JSON & SSE without stale-blob retry
  for (const [label, failFrame, expectCode, leakPattern] of [
    ["missing google", frame({ text: "Unverified search leak", tool: null, mode: 3, thinking: 1, attribution: "Used 4 Neon model" }), "NATIVE_SEARCH_NOT_OBSERVED", /Unverified search leak/],
    ["foreign frame", frame({ text: "Foreign tool frame leak", tool: "gmail", mode: 3, thinking: 1, attribution: "Used 4 Neon model", modelExtra: [v(6, 1)] }), "UNSUPPORTED_NATIVE_TOOL_REPORT", /Foreign tool frame leak/],
  ]) {
    for (const stream of [false, true]) {
      const uploadsBefore = uploadCalls, opensBefore = openCalls;
      nextOpenHandler = () => ({ cancel() {}, events: (async function* () { yield failFrame; yield end; })() });
      const res = await f.request("chat", {
        model: "gemini-neon",
        thinking_level: 1,
        native_search: true,
        stream,
        messages: [{ role: "user", content: [{ type: "text", text: label }, { type: "image_url", image_url: { url: pngUrl } }] }],
      });
      nextOpenHandler = null;
      assert.equal(res.status, 502);
      const errRaw = await res.text();
      assert.equal(JSON.parse(errRaw).error.code, expectCode);
      assert.doesNotMatch(errRaw, leakPattern);
      assert.equal(uploadCalls, uploadsBefore);
      assert.equal(openCalls, opensBefore + 1);
    }
  }

  // 5 & 6. Remote image off -> 403; Remote image on -> 200 (.webp, no URL leak); >16 KiB UTF-8 -> 413
  const dlBefore = downloadCalls, ulBefore = uploadCalls, opBefore = openCalls;
  const rRemoteOff = await f.request("chat", {
    model: "gemini-neon",
    thinking_level: 1,
    native_search: true,
    messages: [{ role: "user", content: [{ type: "text", text: "Check remote" }, { type: "image_url", image_url: { url: "https://example.org/pic" } }] }],
  });
  assert.equal(rRemoteOff.status, 403);
  assert.equal((await rRemoteOff.json()).error.code, "REMOTE_IMAGES_DISABLED");
  assert.equal(downloadCalls, dlBefore);
  assert.equal(uploadCalls, ulBefore);
  assert.equal(openCalls, opBefore);

  f.store.updateSettings({ allowRemoteImages: true });
  nextDownloadImage = { data: WEBP, mimeType: "image/webp", width: 1, height: 1 };
  const rRemoteOn = await f.request("chat", {
    model: "gemini-neon",
    thinking_level: 1,
    native_search: true,
    messages: [{ role: "user", content: [{ type: "text", text: "Check remote webp" }, { type: "image_url", image_url: { url: "https://example.org/pic" } }] }],
  });
  assert.equal(rRemoteOn.status, 200);
  assert.equal(downloadCalls, dlBefore + 1);
  assert.match(f.seen.at(-1).messages[0].content, /Google Search[\s\S]*image-1\.webp/);
  assert.equal(f.seen.at(-1).messages[0].content.includes("https://example.org/pic"), false, "never leak source URL into query");
  assert.equal(f.seen.at(-1).images[0].mimeType, "image/webp");

  const opBeforeOver = openCalls;
  const rOver = await f.request("chat", {
    model: "gemini-neon",
    thinking_level: 1,
    native_search: true,
    messages: [{ role: "user", content: [{ type: "text", text: "中".repeat(5462) }, { type: "image_url", image_url: { url: pngUrl } }] }],
  });
  assert.equal(rOver.status, 413);
  assert.equal((await rOver.json()).error.code, "NATIVE_SEARCH_PROMPT_TOO_LARGE");
  assert.equal(openCalls, opBeforeOver);
});

test("Issue #42: GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES is strictly validated, raises native_search cap cleanly, preserves 16 KiB default & native_youtube cap, and respects GEMINI_PROMPT_MAX_CHARS", async (t) => {
  assert.equal(DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES, 16 * 1024);
  assert.equal(NATIVE_YOUTUBE_PROMPT_MAX_BYTES, 16 * 1024);
  assert.equal(resolveNativeSearchMaxPromptBytes(undefined), 16 * 1024);
  assert.equal(resolveNativeSearchMaxPromptBytes(""), 16 * 1024);
  assert.equal(resolveNativeSearchMaxPromptBytes("16384"), 16384);
  assert.equal(resolveNativeSearchMaxPromptBytes(String(PROMPT_MAX_BYTES)), PROMPT_MAX_BYTES);
  for (const bad of ["0", "-1", "16383", String(PROMPT_MAX_BYTES + 1), "abc", "16384.5", "16384px", 16383, {}]) {
    assert.throws(() => resolveNativeSearchMaxPromptBytes(bad), (err) => err.code === "INVALID_NATIVE_SEARCH_MAX_PROMPT_BYTES");
  }

  const baseBody = { model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: "a" }] };
  const baseBytes = Buffer.byteLength(buildCanonicalPrompt(normalizeChatRequest(baseBody)).messages[0].content, "utf8");
  const exactBudgetDelta = 16 * 1024 - baseBytes;
  assert.doesNotThrow(() => normalizeChatRequest({ model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: "a".repeat(1 + exactBudgetDelta) }] }));
  assert.throws(
    () => normalizeChatRequest({ model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: "a".repeat(2 + exactBudgetDelta) }] }),
    (err) => err.code === "NATIVE_SEARCH_PROMPT_TOO_LARGE" && err.status === 413,
  );

  const cjk18KiB = "가".repeat(6000);
  assert.throws(() => normalizeChatRequest({ model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: cjk18KiB }] }), { code: "NATIVE_SEARCH_PROMPT_TOO_LARGE" });
  assert.doesNotThrow(() => normalizeChatRequest({ model: "gemini-neon", thinking_level: 1, native_search: "auto", messages: [{ role: "user", content: cjk18KiB }] }, { nativeSearchMaxPromptBytes: 32 * 1024 }));
  assert.throws(
    () => normalizeChatRequest({ model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: "가".repeat(11500) }] }, { nativeSearchMaxPromptBytes: 32 * 1024 }),
    (err) => err.code === "NATIVE_SEARCH_PROMPT_TOO_LARGE" && err.status === 413,
  );

  assert.throws(
    () => normalizeChatRequest({ model: "gemini-helium", thinking_level: 1, native_youtube: true, messages: [{ role: "user", content: `https://youtu.be/dQw4w9WgXcQ ${cjk18KiB}` }] }, { nativeSearchMaxPromptBytes: 64 * 1024 }),
    (err) => err.code === "NATIVE_YOUTUBE_PROMPT_TOO_LARGE" && err.status === 413,
  );

  const diagOverDefault = await runNativeSearchDiagnostic({ getAccessToken: async () => "tok", openTurn: () => { throw new Error("must not connect"); }, query: cjk18KiB, model: "gemini-neon", thinkingLevel: 1 });
  assert.equal(diagOverDefault.ok, false);
  assert.equal(diagOverDefault.errorCode, "INVALID_DIAGNOSTIC_INPUT");
  const diagYoutubeRaised = await runNativeSearchDiagnostic({ getAccessToken: async () => "tok", openTurn: () => { throw new Error("must not connect"); }, query: "https://youtu.be/dQw4w9WgXcQ", model: "gemini-helium", thinkingLevel: 1, toolMode: "youtube_tool", maxPromptBytes: 32 * 1024 });
  assert.equal(diagYoutubeRaised.ok, false);
  assert.equal(diagYoutubeRaised.errorCode, "INVALID_DIAGNOSTIC_INPUT");

  const capGw = await setupNativeSearchGateway(t, {
    allowRemoteImages: true,
    nativeSearchMaxPromptBytes: 32 * 1024,
    events: [frame({ text: "CJK search ok", tool: "google", thinking: 1 }), end],
    downloadImages: async (items) => items.map(() => ({ kind: "image", mimeType: "image/png", data: TINY_PNG, width: 1, height: 1 })),
    uploadImages: async (_tok, items) => items.map(({ mimeType }, i) => ({ mimeType, blobId: `blob-${i}` })),
  });
  for (const [api, payload] of [
    ["chat", { model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: cjk18KiB }] }],
    ["responses", { model: "gemini-neon", thinking_level: 1, native_search: "auto", input: cjk18KiB }],
    ["chat", { model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: [{ type: "text", text: cjk18KiB }, { type: "image_url", image_url: { url: "https://example.org/pic.png" } }] }] }],
  ]) {
    const res = await capGw.request(api, payload);
    assert.equal(res.status, 200, `${api} with 18 KiB CJK prompt should succeed under 32 KiB cap`);
  }

  const nonSearchNormalized = normalizeChatRequest({ model: "gemini-neon", messages: [{ role: "user", content: "ordinary turn" }] }, { nativeSearchMaxPromptBytes: 32 * 1024 });
  const nonSearchProvider = new NativeDirectProvider(
    { getValidAccessToken: async () => "tok" },
    { openTurn: () => ({ cancel() {}, events: (async function* () { yield frame({ text: "ordinary ok", tool: null, thinking: 2 }); yield end; })() }) },
  );
  const nonSearchOut = await nonSearchProvider.runTurn("acc-1", nonSearchNormalized, () => {}, { preNormalized: true, nativeSearchMaxPromptBytes: 32 * 1024 });
  assert.equal(nonSearchOut.content, "ordinary ok");

  const envDir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()), "native-search-env-"));
  t.after(() => fs.rmSync(envDir, { recursive: true, force: true }));
  const badEnvFile = path.join(envDir, ".env");
  fs.writeFileSync(badEnvFile, "GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES=1024\n", { mode: 0o600 });
  let startStderr = "", startStatus = 0;
  try {
    execFileSync(process.execPath, ["src/gateway-server.mjs"], { env: { ...process.env, GATEWAY_ENV_FILE: badEnvFile, GATEWAY_DATA_DIR: envDir }, encoding: "utf8", stdio: "pipe" });
  } catch (err) {
    startStatus = err.status;
    startStderr = String(err.stderr || "");
  }
  assert.equal(startStatus, 1);
  const parsedStartErr = JSON.parse(startStderr.trim().split("\n").at(-1));
  assert.equal(parsedStartErr.event, "gateway.start_failed");
  assert.equal(parsedStartErr.code, "INVALID_NATIVE_SEARCH_MAX_PROMPT_BYTES");

  const precedenceOut = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", `import { normalizeChatRequest } from "./src/openai-contract.mjs"; try { normalizeChatRequest({ model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: "a".repeat(25000) }] }); console.log("UNEXPECTED_OK"); } catch (e) { console.log(e.code); }`],
    { env: { ...process.env, GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES: "65536", GEMINI_PROMPT_MAX_CHARS: "20000" }, encoding: "utf8" },
  );
  assert.equal(precedenceOut.trim(), "PROMPT_TOO_LARGE");
});
