import test from "node:test";
import assert from "node:assert/strict";
import {
  lengthDelimited as m,
  varintField as v,
} from "../native-wire/protobuf.mjs";
import {
  INTERNAL_RAW_ANSWER,
  mapNativeSearchAnnotations,
  extractNativeSearchSources,
} from "../src/gateway/native-search-citations.mjs";
import { NativeDirectProvider } from "../src/native-provider.mjs";
import {
  citationMsg,
  webSourceMsg,
  thoughtSummaryStatus,
  googleFinalStatus,
  frame,
  end,
  setupNativeSearchGateway,
  makeSearchBody,
  parseSseEvents,
} from "./helpers/native-search-helpers.mjs";

test("mapNativeSearchAnnotations handles draft filtering, UTF-16 spans, sanitization, dedupe, 64 cap, unmappable rawAnswer, and BOM offsets", () => {
  const multibyte = "🌍 你好 Example docs https://sub.example.org/page";
  const prefixBytes = Buffer.byteLength("🌍 你好 ");
  const spanBytes = Buffer.byteLength("Example");
  const expectedStart = "🌍 你好 ".length;
  const expectedEnd = expectedStart + "Example".length;

  const annotations = mapNativeSearchAnnotations(multibyte, {
    lastTextFrameIndex: 2,
    citations: [
      { frameIndex: 1, link: "https://stale.example.org/", startIndex: 0, endIndex: 3, untrustedHtmlTitle: "Stale draft" },
      { frameIndex: 2, link: "https://example.org/a", startIndex: prefixBytes, endIndex: prefixBytes + spanBytes, untrustedHtmlTitle: "<b>Example</b>\x07 <i>Title</i>" },
      { frameIndex: 2, link: "https://example.org/a", startIndex: prefixBytes, endIndex: prefixBytes + spanBytes, untrustedHtmlTitle: "Duplicate ignored" },
      { frameIndex: 2, link: "https://example.org/a", startIndex: 0, endIndex: Buffer.byteLength("🌍") },
      { frameIndex: 2, link: "https://sub.example.org/page", startIndex: 1, endIndex: 4, untrustedHtmlTitle: "<b></b>" },
      { frameIndex: 2, link: "https://oob.example.org/page", startIndex: 0, endIndex: 9999, untrustedHtmlTitle: "<b>OOB</b>" },
      { frameIndex: 2, link: "javascript:alert(1)", startIndex: 0, endIndex: 2 },
    ],
    webSources: [
      { frameIndex: 1, url: "https://stale-src.example.org/", sourceTitle: "Stale Source" },
      { frameIndex: 2, url: "https://private.example.org/", sourceTitle: "Account Source", forceAccount: true },
      { frameIndex: 2, url: "https://extra.example.org/guide", sourceTitle: "Extra\x00 Guide " + "x".repeat(600) },
      { frameIndex: 2, url: "https://example.org/a", sourceTitle: "Clean Source Title" },
    ],
  });

  const urlStart = multibyte.indexOf("https://sub.example.org/page");
  assert.equal(annotations.length, 5);
  assert.deepEqual(annotations[0], {
    type: "url_citation",
    url: "https://example.org/a",
    title: "Clean Source Title",
    start_index: expectedStart,
    end_index: expectedEnd,
  });
  assert.equal(multibyte.slice(annotations[0].start_index, annotations[0].end_index), "Example");
  assert.deepEqual(annotations[1], {
    type: "url_citation",
    url: "https://example.org/a",
    title: "Clean Source Title",
    start_index: 0,
    end_index: "🌍".length,
  });
  assert.deepEqual(annotations[2], {
    type: "url_citation",
    url: "https://sub.example.org/page",
    title: "sub.example.org",
    start_index: urlStart,
    end_index: urlStart + "https://sub.example.org/page".length,
  });
  assert.deepEqual(annotations[3], {
    type: "url_citation",
    url: "https://oob.example.org/page",
    title: "OOB",
    start_index: multibyte.length,
    end_index: multibyte.length,
  });
  assert.equal(annotations[4].url, "https://extra.example.org/guide");
  assert.equal(annotations[4].title.length, 512);
  assert.ok(annotations[4].title.startsWith("Extra Guide "));
  assert.equal(annotations[4].start_index, multibyte.length);
  assert.equal(annotations[4].end_index, multibyte.length);

  const htmlOnly = mapNativeSearchAnnotations("Answer", {
    lastTextFrameIndex: 1,
    citations: [{ frameIndex: 1, link: "https://docs.example.org/", untrustedHtmlTitle: "<b>Docs</b> &amp; Guide\n" }],
    webSources: [],
  });
  assert.equal(htmlOnly[0].title, "Docs &amp; Guide");
  assert.deepEqual([htmlOnly[0].start_index, htmlOnly[0].end_index], [6, 6]);

  const manyCitations = Array.from({ length: 80 }, (_, i) => ({
    frameIndex: 1,
    link: `https://example.org/p/${i}`,
    startIndex: 0,
    endIndex: 1,
    untrustedHtmlTitle: `Title ${i}`,
  }));
  assert.equal(mapNativeSearchAnnotations("Answer text", { lastTextFrameIndex: 1, citations: manyCitations, webSources: [] }).length, 64);
  assert.equal(extractNativeSearchSources({ lastTextFrameIndex: 1, citations: manyCitations, webSources: [] }).length, 64);

  const unmappableReport = {
    lastTextFrameIndex: 1,
    citations: [{ frameIndex: 1, link: "https://example.org/u", startIndex: 0, endIndex: 12, title: "Doc" }],
    webSources: [],
  };
  Object.defineProperty(unmappableReport, INTERNAL_RAW_ANSWER, {
    value: "Completely different raw text without matching stripped output",
    enumerable: false,
  });
  assert.equal({ ...unmappableReport }[INTERNAL_RAW_ANSWER], undefined);
  assert.deepEqual(mapNativeSearchAnnotations("Clean final text", unmappableReport), [
    { type: "url_citation", url: "https://example.org/u", title: "Doc", start_index: 16, end_index: 16 },
  ]);

  const bomReport = {
    lastTextFrameIndex: 1,
    citations: [{ frameIndex: 1, link: "https://example.org/bom", startIndex: 23, endIndex: 26, title: "BOM Doc" }],
    webSources: [],
  };
  Object.defineProperty(bomReport, INTERNAL_RAW_ANSWER, { value: "\ufeff[span_0](start_span)abcdef", enumerable: false });
  assert.deepEqual(mapNativeSearchAnnotations("\ufeffabcdef", bomReport), [
    { type: "url_citation", url: "https://example.org/bom", title: "BOM Doc", start_index: 1, end_index: 4 },
  ]);
});

test("Chat JSON & SSE preserves validated answer, typed evidence, medium effort echo, and url_citation annotations", async (t) => {
  const f = await setupNativeSearchGateway(t);

  for (const stream of [false, true]) {
    f.resetSeen();
    const r = await f.request("chat", makeSearchBody("chat", stream));
    assert.equal(r.status, 200);
    assert.equal(f.seen.length, 1);
    assert.equal(f.seen[0].allowNativeTools, true);
    assert.equal(f.seen[0].modeCategory, null);
    assert.equal(f.seen[0].thinkingLevel, null);
    assert.equal(f.seen[0].smartModelSelection, true);
    assert.equal(f.seen[0].temporaryChat, true);
    assert.match(f.seen[0].messages[0].content, /Keep source URLs/);
    const raw = await r.text();
    assert.doesNotMatch(raw, /synthetic-response|"tool_calls"|"function_call"|"web_search_call"/);
    let result;
    if (!stream) result = JSON.parse(raw);
    else {
      const lines = raw.split("\n").filter((x) => x.startsWith("data: ")).map((x) => x.slice(6));
      assert.equal(lines.at(-1), "[DONE]");
      const objects = lines.slice(0, -1).map(JSON.parse);
      assert.equal(objects.filter((x) => x.native_search).length, 1);
      result = objects.find((x) => x.native_search);
    }
    assert.equal(result.native_search.googleToolReported, true);
    assert.equal(result.native_search.provider, "gemini");
    assert.equal(result.native_search.revisionCount, 1);
    assert.equal(result.native_search.structuredCitationCount, 0);
    assert.equal(result.native_search.mappedAnnotationCount, 0);
    assert.deepEqual(result.native_search.sources, []);
    assert.equal(result.native_search.sourceFormat, "answer_text; no_public_web_annotations");
    if (!stream) assert.equal(result.choices[0].message.annotations, undefined);
    assert.match(raw, /Final source https/);
  }

  // Medium effort echo
  f.resetSeen();
  const effortReq = makeSearchBody("chat");
  delete effortReq.thinking_level;
  effortReq.reasoning_effort = "medium";
  const effortRes = await f.request("chat", effortReq);
  assert.equal(effortRes.status, 200);
  assert.equal(effortRes.headers.get("x-requested-thinking-level"), "4");
  assert.equal(effortRes.headers.get("x-thinking-level"), "2");
  assert.equal(effortRes.headers.get("x-reasoning-effort"), "medium");
  assert.equal(f.seen[0].thinkingLevel, null);
  const effortData = await effortRes.json();
  assert.equal(effortData.native_search.googleToolReported, true);
  assert.equal(effortData.reasoning_effort, "medium");

  // url_citation annotations and sanitized sources across JSON & SSE
  const finalText = "Node.js docs at https://nodejs.org/api/ and Guide.";
  f.setEvents([
    frame({
      text: "draft answer",
      complete: false,
      modelExtra: [
        citationMsg({ url: "https://stale-draft.example.org/", start: 0, end: 5, title: "Draft" }),
        webSourceMsg({ url: "https://stale-draft.example.org/", sourceTitle: "Draft" }),
      ],
    }),
    frame({
      text: finalText,
      complete: true,
      modelExtra: [
        citationMsg({ url: "https://nodejs.org/api/", start: 0, end: 12, title: "<b>Node.js API</b>" }),
        webSourceMsg({ url: "https://guide.example.org/", sourceTitle: "Public Guide" }),
        webSourceMsg({ url: "https://private.example.org/", sourceTitle: "Private", forceAccount: true }),
      ],
    }),
    end,
  ]);
  const expected = [
    { type: "url_citation", url: "https://nodejs.org/api/", title: "Node.js API", start_index: 0, end_index: 12 },
    { type: "url_citation", url: "https://guide.example.org/", title: "Public Guide", start_index: finalText.length, end_index: finalText.length },
  ];
  const expectedChatAnns = expected.map((a) => ({
    type: "url_citation",
    url_citation: { url: a.url, title: a.title, start_index: a.start_index, end_index: a.end_index },
  }));
  for (const stream of [false, true]) {
    const r = await f.request("chat", makeSearchBody("chat", stream));
    assert.equal(r.status, 200);
    const raw = await r.text();
    assert.doesNotMatch(raw, /stale-draft|private\.example\.org|<b>/);
    if (!stream) {
      const result = JSON.parse(raw);
      assert.equal(result.native_search.sourceFormat, "url_citation_annotations");
      assert.equal(result.native_search.mappedAnnotationCount, 2);
      assert.deepEqual(result.native_search.sources, [
        { url: "https://nodejs.org/api/", title: "Node.js API" },
        { url: "https://guide.example.org/", title: "Public Guide" },
      ]);
      assert.deepEqual(result.choices[0].message.annotations, expectedChatAnns);
    } else {
      const objects = parseSseEvents(raw);
      const finishChunk = objects.find((x) => x.choices[0]?.finish_reason === "stop");
      assert.equal(finishChunk.native_search.sourceFormat, "url_citation_annotations");
      assert.equal(finishChunk.native_search.mappedAnnotationCount, 2);
      assert.deepEqual(finishChunk.choices[0].delta.annotations, expectedChatAnns);
    }
  }

  // Only forceAccount webSource -> empty public annotations
  f.setEvents([
    frame({
      text: "Internal answer.",
      complete: true,
      modelExtra: [webSourceMsg({ url: "https://private.example.org/", sourceTitle: "Private", forceAccount: true })],
    }),
    end,
  ]);
  const privRes = await f.request("chat", makeSearchBody("chat", false));
  assert.equal(privRes.status, 200);
  const privData = await privRes.json();
  assert.equal(privData.choices[0].message.annotations, undefined);
  assert.equal(privData.native_search.mappedAnnotationCount, 0);
  assert.deepEqual(privData.native_search.sources, []);
  assert.equal(privData.native_search.sourceFormat, "answer_text; no_public_web_annotations");
});

test("Chat native_search naming Neon, Argon, Helium or Hydrogen returns the Auto answer with citations across reported modes", async (t) => {
  const url = "https://docs.example.org/named";
  const citeMeta = [
    citationMsg({ url, start: 0, end: 5, title: "Named Docs" }),
    webSourceMsg({ url, sourceTitle: "Named Docs", forceAccount: false }),
  ];
  const f = await setupNativeSearchGateway(t);
  for (const [requestedModel, effort, reqLevel] of [
    ["gemini-neon", "medium", 4],
    ["gemini-argon", "low", 1],
    ["gemini-helium", "none", 0],
    ["gemini-hydrogen", "medium", 4],
  ]) {
    for (const reported of [
      { mode: 6, thinking: 1, attribution: "Used auto model selection" },
      { mode: 1, thinking: 2, attribution: "Used 4 Hydrogen model" },
      { mode: 3, thinking: 0, attribution: "Used 4 Neon High model" },
      { mode: 6, thinking: 1, attribution: null },
    ]) {
      f.setEvents([frame({ text: "Named docs answer", ...reported, modelExtra: citeMeta }), end]);
      for (const stream of [false, true]) {
        const label = `${requestedModel} reported as mode ${reported.mode} (chat, stream=${stream})`;
        f.resetSeen();
        const res = await f.request("chat", {
          model: requestedModel,
          native_search: true,
          stream,
          reasoning_effort: effort,
          messages: [{ role: "user", content: "Latest release?" }],
        });
        const raw = await res.text();
        assert.equal(res.status, 200, `${label}: ${raw.slice(0, 180)}`);
        assert.equal(res.headers.get("x-native-mode"), String(reported.mode), label);
        assert.equal(res.headers.get("x-requested-thinking-level"), String(reqLevel), label);
        assert.equal(res.headers.get("x-thinking-level"), String(reported.thinking), label);
        assert.equal(res.headers.get("x-reasoning-effort"), effort, label);
        assert.doesNotMatch(raw, /Used (?:4|auto)|"attribution"/, label);
        assert.match(raw, /Named docs answer/, label);

        const events = stream ? parseSseEvents(raw) : [JSON.parse(raw)];
        const final = events.find((x) => x.native_search);
        assert.equal(final.model, "gemini-auto", label);
        assert.equal(final.native_search.googleToolReported, true, label);
        assert.equal(final.native_search.mappedAnnotationCount, 1, label);
        const citedUrls = events
          .flatMap((x) => (x.choices[0]?.delta ?? x.choices[0]?.message)?.annotations ?? [])
          .map((x) => x.url_citation.url);
        assert.deepEqual(citedUrls, [url], label);

        const sent = f.seen.at(-1);
        assert.equal(f.seen.length, 1, label);
        assert.equal(sent.modeCategory, null, label);
        assert.equal(sent.thinkingLevel, null, label);
        assert.equal(sent.smartModelSelection, true, label);
        assert.equal(sent.temporaryChat, true, label);
        assert.equal(sent.allowNativeTools, true, label);
      }
    }
  }
});

test("Chat native_search keeps attribution private, never verifies named model, preserves 429/422 statuses, and rotates on quota failover", async (t) => {
  const f = await setupNativeSearchGateway(t);
  for (const [model, mode, attr] of [
    ["gemini-neon", 3, "Used 4 Neon High model"],
    ["gemini-helium", 1, "Used 4 Hydrogen model"],
  ]) {
    f.setEvents([frame({ text: `Answer for ${model}`, mode, thinking: 2, attribution: attr }), end]);
    const res = await f.request("chat", { model, native_search: true, messages: [{ role: "user", content: "Verify state" }] });
    assert.equal(res.status, 200);
    const raw = await res.text();
    assert.doesNotMatch(raw, /Used 4 (Neon High|Hydrogen) model|"attribution"/);
    assert.equal(f.store.data.accounts[0].providerStates?.[model], undefined);
  }

  // Quota downgrade reason 8 -> 429 NATIVE_QUOTA_INSUFFICIENT
  f.setEvents([frame({ mode: 1, thinking: 2, clientExtra: [v(31, 8)] }), end]);
  const rQuota = await f.request("chat", { model: "gemini-helium", native_search: true, messages: [{ role: "user", content: "Quota test" }] });
  assert.equal(rQuota.status, 429);
  const quotaErr = (await rQuota.json()).error;
  assert.equal(quotaErr.code, "NATIVE_QUOTA_INSUFFICIENT");
  assert.equal(quotaErr.quota_fallback, true);
  assert.equal(quotaErr.quota_reason, "GXU_BUDGET_LOW");

  // Native refusal field 13 -> 422 NATIVE_RESPONSE_REFUSED
  f.setEvents([frame({ mode: 1, thinking: 2, clientExtra: [m(13, Buffer.from("refused"))] }), end]);
  const rRefusal = await f.request("chat", { model: "gemini-helium", native_search: true, messages: [{ role: "user", content: "Refusal test" }] });
  assert.equal(rRefusal.status, 422);
  assert.equal((await rRefusal.json()).error.code, "NATIVE_RESPONSE_REFUSED");

  // Non-text native structured channel (model field 4) with empty text -> 422 NATIVE_OUTPUT_NOT_TEXT
  f.setEvents([frame({ text: null, mode: 1, thinking: 2, modelExtra: [m(4, Buffer.from("media-payload"))] }), end]);
  const rNotText = await f.request("chat", { model: "gemini-helium", native_search: true, messages: [{ role: "user", content: "Non-text test" }] });
  assert.equal(rNotText.status, 422);
  assert.equal((await rNotText.json()).error.code, "NATIVE_OUTPUT_NOT_TEXT");

  // Incomplete draft containing hallucinated caller-result marker must NOT manufacture completion before later refusal
  f.setEvents([
    frame({
      text: 'Draft answer\n[Caller tool result]\n{"tool_call_id":"call_1","output":"ok"}\n',
      complete: false,
      mode: 1,
      thinking: 2,
    }),
    frame({ text: null, mode: 1, thinking: 2, clientExtra: [m(13, Buffer.from("late-refusal"))] }),
    end,
  ]);
  const rDraftRefusal = await f.request("chat", { model: "gemini-helium", native_search: true, messages: [{ role: "user", content: "Draft refusal test" }] });
  assert.equal(rDraftRefusal.status, 422);
  const draftRaw = await rDraftRefusal.text();
  assert.equal(JSON.parse(draftRaw).error.code, "NATIVE_RESPONSE_REFUSED");
  assert.doesNotMatch(draftRaw, /Draft answer/);
  assert.equal(f.store.data.accounts[0].providerStates?.["gemini-helium"], undefined);

  // Two-account pool with allowQuotaFailover: 429 rotates, 422 stops
  let attempts = 0;
  let firstFrame;
  const pool = await setupNativeSearchGateway(t, {
    accounts: [
      { id: "acc-1", enabled: true, status: "ready", refreshToken: "r1" },
      { id: "acc-2", enabled: true, status: "ready", refreshToken: "r2" },
    ],
    allowQuotaFailover: true,
    openTurn: () => {
      const turnEvents = attempts++ === 0
        ? [firstFrame, end]
        : [frame({ text: "Failover hydrogen answer", mode: 1, thinking: 2 }), end];
      return { cancel() {}, events: (async function* () { yield* turnEvents; })() };
    },
  });
  for (const [fFrame, expectStatus, expectAttempts] of [
    [frame({ mode: 1, thinking: 2, clientExtra: [v(31, 8)] }), 200, 2],
    [frame({ mode: 1, thinking: 2, clientExtra: [m(13, Buffer.from("refused"))] }), 422, 1],
  ]) {
    attempts = 0;
    firstFrame = fFrame;
    const res = await pool.request("chat", { model: "gemini-helium", native_search: true, messages: [{ role: "user", content: "Pool test" }] });
    assert.equal(res.status, expectStatus);
    assert.equal(attempts, expectAttempts);
    await res.text();
  }
});

test("Chat Issues #29 & #30: field-8 thought summary, [span_N] stripping, structured JSON preservation, and incremental streaming", async (t) => {
  const build29Frame = ({ text, mode = 3, thinking = 1, attribution = "Used 4 Neon model", statuses = [], modelExtra = [], complete = true }) =>
    frame({ id: "resp-29-30", text, tool: null, mode, thinking, attribution, complete, modelExtra, clientExtra: [...statuses, v(11, 0), v(31, 0)] });

  const rawSpanText = "[span_0](start_span)中文🎉 Release notes:[span_0](end_span) keep `[span_9](start_span)` and [span_1](start_span)updated API.[span_1](end_span)";
  const expectedCleanText = "中文🎉 Release notes: keep `[span_9](start_span)` and updated API.";
  const rawSpanBuf = Buffer.from(rawSpanText, "utf8");
  const citeStartByte = rawSpanBuf.indexOf(Buffer.from("[span_1](start_span)", "utf8"));
  const citeEndByte = rawSpanBuf.length;

  const f = await setupNativeSearchGateway(t, [
    build29Frame({ text: "Secret unsearched answer", statuses: [thoughtSummaryStatus("Thinking through the prompt")] }),
    end,
  ]);

  // #30a: benign field-8 without google invocation -> 502 NATIVE_SEARCH_NOT_OBSERVED with zero text leak (Chat JSON & SSE)
  for (const stream of [false, true]) {
    const res = await f.request("chat", { model: "gemini-neon", thinking_level: 1, native_search: true, stream, messages: [{ role: "user", content: "Rewrite this" }] });
    assert.equal(res.status, 502);
    const bodyText = await res.text();
    assert.equal(JSON.parse(bodyText).error.code, "NATIVE_SEARCH_NOT_OBSERVED");
    assert.doesNotMatch(bodyText, /Secret unsearched answer/);
  }

  // #30b: benign field-8 + google invocation -> 200 OK
  f.setEvents([
    build29Frame({ text: "Verified searched answer", statuses: [thoughtSummaryStatus("Thinking through the prompt"), googleFinalStatus] }),
    end,
  ]);
  const okRes = await f.request("chat", { model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: "Search something" }] });
  assert.equal(okRes.status, 200);
  assert.equal((await okRes.json()).choices[0].message.content, "Verified searched answer");

  // #30c: unclassified field-8 stays 502 UNSUPPORTED_NATIVE_TOOL_REPORT
  f.setEvents([build29Frame({ text: "Should stay blocked", statuses: [m(8, m(1, Buffer.from("Bare unknown field 8")))] }), end]);
  const badRes = await f.request("chat", { model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: "Check fail closed" }] });
  assert.equal(badRes.status, 502);
  assert.equal((await badRes.json()).error.code, "UNSUPPORTED_NATIVE_TOOL_REPORT");

  // #29: Helium level 1 strips [span_N] markers cleanly and aligns url_citation offsets (Chat JSON & SSE)
  f.setEvents([
    build29Frame({
      text: rawSpanText,
      mode: 1,
      thinking: 1,
      attribution: "Used 4 Hydrogen model",
      statuses: [googleFinalStatus],
      modelExtra: [
        citationMsg({ url: "https://example.org/release", start: citeStartByte, end: citeEndByte, title: "Release Notes" }),
        webSourceMsg({ url: "https://example.org/release", sourceTitle: "Release Notes", forceAccount: false }),
      ],
    }),
    end,
  ]);
  const expectedCiteStart = expectedCleanText.indexOf("updated API.");
  const expectedCiteEnd = expectedCleanText.length;

  const chatJsonRes = await f.request("chat", { model: "gemini-helium", thinking_level: 1, native_search: true, messages: [{ role: "user", content: "Summarize release notes" }] });
  assert.equal(chatJsonRes.status, 200);
  const chatJson = await chatJsonRes.json();
  assert.equal(chatJson.choices[0].message.content, expectedCleanText);
  assert.deepEqual(chatJson.choices[0].message.annotations, [{
    type: "url_citation",
    url_citation: { url: "https://example.org/release", title: "Release Notes", start_index: expectedCiteStart, end_index: expectedCiteEnd },
  }]);
  assert.equal(chatJson.choices[0].message.content.slice(expectedCiteStart, expectedCiteEnd), "updated API.");

  const chatSseRes = await f.request("chat", { model: "gemini-helium", thinking_level: 1, native_search: true, stream: true, messages: [{ role: "user", content: "Summarize release notes" }] });
  assert.equal(chatSseRes.status, 200);
  const chatSseText = await chatSseRes.text();
  assert.doesNotMatch(chatSseText, /\[span_0\]/);
  assert.doesNotMatch(chatSseText, /\[span_1\]/);
  assert.match(chatSseText, /`\[span_9\]\(start_span\)`/);
  assert.match(chatSseText, new RegExp(`"start_index":${expectedCiteStart},"end_index":${expectedCiteEnd}`));

  // Structured Outputs (response_format: json_object) preserves literal [span_N] inside bare JSON strings
  const jsonText = '{"markdown":"[span_0](start_span)Release notes[span_0](end_span)"}';
  const structProvider = new NativeDirectProvider(
    { getValidAccessToken: async () => "tok" },
    {
      openTurn: () => ({
        cancel() {},
        events: (async function* () {
          yield build29Frame({ text: jsonText, mode: 1, thinking: 1, attribution: "Used 4 Hydrogen model", complete: true });
          yield end;
        })(),
      }),
    },
  );
  const structRes = await structProvider.runTurn(
    "acc-json",
    { model: "gemini-helium", thinking_level: 1, response_format: { type: "json_object" }, messages: [{ role: "user", content: "Return JSON" }] },
    () => {},
  );
  assert.equal(structRes.content, jsonText);

  // Direct NativeDirectProvider with incrementalOutput: true streaming cumulative frames split mid-marker
  const cumulativeSnapshots = [
    "[span_0](sta",
    "[span_0](start_span)Hello ",
    "[span_0](start_span)Hello world[span_0](en",
    "[span_0](start_span)Hello world[span_0](end_span) and `[span_1](start_span)`",
    "[span_0](start_span)Hello world[span_0](end_span) and `[span_1](start_span)` done.",
  ];
  const incProvider = new NativeDirectProvider(
    { getValidAccessToken: async () => "tok" },
    {
      openTurn: () => ({
        cancel() {},
        events: (async function* () {
          for (let i = 0; i < cumulativeSnapshots.length; i++) {
            yield build29Frame({ text: cumulativeSnapshots[i], mode: 1, thinking: 1, attribution: "Used 4 Hydrogen model", complete: i === cumulativeSnapshots.length - 1 });
          }
          yield end;
        })(),
      }),
    },
  );
  const deltas = [];
  const incResult = await incProvider.runTurn(
    "acc-inc",
    { model: "gemini-helium", thinking_level: 1, messages: [{ role: "user", content: "hi" }] },
    (delta) => { if (typeof delta?.content === "string" && delta.content) deltas.push(delta.content); },
    { incrementalOutput: true },
  );
  assert.equal(incResult.content, "Hello world and `[span_1](start_span)` done.");
  assert.equal(deltas.join(""), incResult.content);
  assert.ok(deltas.length >= 2, "expected incremental streaming deltas across frames");
});
