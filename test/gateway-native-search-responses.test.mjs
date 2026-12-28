import test from "node:test";
import assert from "node:assert/strict";
import {
  lengthDelimited as m,
  varintField as v,
} from "../native-wire/protobuf.mjs";
import {
  normalizeChatRequest,
  normalizeResponsesRequest,
  buildCanonicalPrompt,
} from "../src/openai-contract.mjs";
import {
  str,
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

test("Responses JSON & SSE preserves validated answer, typed evidence, medium effort echo, and url_citation annotations", async (t) => {
  const f = await setupNativeSearchGateway(t);

  for (const stream of [false, true]) {
    f.resetSeen();
    const r = await f.request("responses", makeSearchBody("responses", stream));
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
      const objects = parseSseEvents(raw);
      assert.equal(objects.at(-1).type, "response.completed");
      result = objects.at(-1).response;
    }
    assert.equal(result.native_search.googleToolReported, true);
    assert.equal(result.native_search.provider, "gemini");
    assert.equal(result.native_search.revisionCount, 1);
    assert.equal(result.native_search.structuredCitationCount, 0);
    assert.equal(result.native_search.mappedAnnotationCount, 0);
    assert.deepEqual(result.native_search.sources, []);
    assert.equal(result.native_search.sourceFormat, "answer_text; no_public_web_annotations");
    assert.deepEqual(result.output[0].content[0].annotations, []);
    assert.match(raw, /Final source https/);
  }

  // Medium effort echo
  f.resetSeen();
  const effortReq = makeSearchBody("responses");
  delete effortReq.thinking_level;
  effortReq.reasoning = { effort: "medium" };
  const effortRes = await f.request("responses", effortReq);
  assert.equal(effortRes.status, 200);
  assert.equal(effortRes.headers.get("x-requested-thinking-level"), "4");
  assert.equal(effortRes.headers.get("x-thinking-level"), "2");
  assert.equal(effortRes.headers.get("x-reasoning-effort"), "medium");
  assert.equal(f.seen[0].thinkingLevel, null);
  const effortData = await effortRes.json();
  assert.equal(effortData.native_search.googleToolReported, true);
  assert.equal(effortData.reasoning.effort, "medium");

  // url_citation annotations + SSE ordering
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

  for (const stream of [false, true]) {
    const r = await f.request("responses", makeSearchBody("responses", stream));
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
      assert.deepEqual(result.output[0].content[0].annotations, expected);
    } else {
      const objects = parseSseEvents(raw);
      const types = objects.map((e) => e.type);
      const partAdded = objects.find((e) => e.type === "response.content_part.added");
      assert.deepEqual(partAdded.part.annotations, []);
      const addedEvents = objects.filter((e) => e.type === "response.output_text.annotation.added");
      assert.equal(addedEvents.length, 2);
      assert.deepEqual(addedEvents.map((e) => e.annotation_index), [0, 1]);
      assert.deepEqual(addedEvents.map((e) => e.annotation), expected);
      const firstAnnIdx = types.indexOf("response.output_text.annotation.added");
      const lastAnnIdx = types.lastIndexOf("response.output_text.annotation.added");
      const textDoneIdx = types.indexOf("response.output_text.done");
      assert.ok(firstAnnIdx > types.indexOf("response.output_text.delta") && lastAnnIdx < textDoneIdx);
      const completed = objects.at(-1);
      assert.equal(completed.type, "response.completed");
      assert.equal(completed.response.native_search.sourceFormat, "url_citation_annotations");
      assert.deepEqual(completed.response.output[0].content[0].annotations, expected);
    }
  }
});

test("Responses native_search naming Neon, Argon, Helium or Hydrogen returns the Auto answer with citations across reported modes", async (t) => {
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
        const label = `${requestedModel} reported as mode ${reported.mode} (responses, stream=${stream})`;
        f.resetSeen();
        const res = await f.request("responses", {
          model: requestedModel,
          native_search: true,
          stream,
          reasoning: { effort },
          input: "Latest release?",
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
        const final = stream ? events.at(-1).response : events[0];
        assert.equal(final.model, "gemini-auto", label);
        assert.equal(final.native_search.googleToolReported, true, label);
        assert.equal(final.native_search.mappedAnnotationCount, 1, label);
        assert.deepEqual(final.output[0].content[0].annotations.map((x) => x.url), [url], label);
        if (stream) {
          assert.ok(events.some((x) => x.type === "response.output_text.annotation.added" && x.annotation?.url === url), label);
        }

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

test("Responses Issues #29 & #30: field-8 thought summary fail-closed and [span_N] stripping with citation alignment", async (t) => {
  const build29Frame = ({ text, mode = 3, thinking = 1, attribution = "Used 4 Neon model", statuses = [], modelExtra = [] }) =>
    frame({ id: "resp-29-30", text, tool: null, mode, thinking, attribution, complete: true, modelExtra, clientExtra: [...statuses, v(11, 0), v(31, 0)] });

  const f = await setupNativeSearchGateway(t, [
    build29Frame({ text: "Secret unsearched answer", statuses: [thoughtSummaryStatus("Thinking through the prompt")] }),
    end,
  ]);
  for (const stream of [false, true]) {
    const res = await f.request("responses", { model: "gemini-neon", thinking_level: 1, native_search: true, stream, input: "Rewrite this" });
    assert.equal(res.status, 502);
    const bodyText = await res.text();
    assert.equal(JSON.parse(bodyText).error.code, "NATIVE_SEARCH_NOT_OBSERVED");
    assert.doesNotMatch(bodyText, /Secret unsearched answer/);
  }

  const rawSpanText = "[span_0](start_span)中文🎉 Release notes:[span_0](end_span) keep `[span_9](start_span)` and [span_1](start_span)updated API.[span_1](end_span)";
  const expectedCleanText = "中文🎉 Release notes: keep `[span_9](start_span)` and updated API.";
  const rawSpanBuf = Buffer.from(rawSpanText, "utf8");
  const citeStartByte = rawSpanBuf.indexOf(Buffer.from("[span_1](start_span)", "utf8"));
  const citeEndByte = rawSpanBuf.length;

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

  const respJsonRes = await f.request("responses", { model: "gemini-helium", thinking_level: 1, native_search: true, input: "Summarize release notes" });
  assert.equal(respJsonRes.status, 200);
  const respJson = await respJsonRes.json();
  const respPart = respJson.output[0].content[0];
  assert.equal(respPart.text, expectedCleanText);
  assert.deepEqual(respPart.annotations, [{
    type: "url_citation",
    url: "https://example.org/release",
    title: "Release Notes",
    start_index: expectedCiteStart,
    end_index: expectedCiteEnd,
  }]);

  const respSseRes = await f.request("responses", { model: "gemini-helium", thinking_level: 1, native_search: true, stream: true, input: "Summarize release notes" });
  assert.equal(respSseRes.status, 200);
  const respSseText = await respSseRes.text();
  assert.doesNotMatch(respSseText, /\[span_0\]/);
  assert.doesNotMatch(respSseText, /\[span_1\]/);
  assert.match(respSseText, /response\.output_text\.annotation\.added/);
  assert.match(respSseText, new RegExp(`"start_index":${expectedCiteStart},"end_index":${expectedCiteEnd}`));
});

test("Issue #41: native_search: 'auto' supports searched 200, cleanly unsearched 200, and fails closed on ambiguous Google traces or foreign tools", async (t) => {
  for (const invalid of ["required", "AUTO", "", 1, null, {}]) {
    assert.throws(
      () => normalizeChatRequest({ model: "gemini-neon", native_search: invalid, messages: [{ role: "user", content: "hi" }] }),
      (err) => err.code === "INVALID_NATIVE_SEARCH" && err.status === 400 && err.param === "native_search",
    );
    assert.throws(
      () => normalizeResponsesRequest({ model: "gemini-neon", native_search: invalid, input: "hi" }),
      (err) => err.code === "INVALID_NATIVE_SEARCH" && err.status === 400 && err.param === "native_search",
    );
  }
  const autoNorm = normalizeChatRequest({
    model: "gemini-neon",
    thinking_level: 1,
    native_search: "auto",
    messages: [{ role: "user", content: "Rewrite this." }],
  });
  assert.equal(autoNorm.native_search, "auto");
  assert.match(buildCanonicalPrompt(autoNorm).messages[0].content, /when the provided prompt alone is sufficient, answer directly without searching/);
  assert.throws(
    () => normalizeChatRequest({ model: "gemini-neon", native_search: "auto", response_format: { type: "json_object" }, messages: [{ role: "user", content: "hi" }] }),
    { code: "NATIVE_SEARCH_RESPONSE_FORMAT_CONFLICT" },
  );

  // Cleanly unsearched 200 OK (including benign field-8 thought summary) across Chat & Responses JSON + SSE
  const f = await setupNativeSearchGateway(t, [
    frame({ text: "Quick brown fox jumps over lazy dog.", tool: null, thinking: 1, clientExtra: [thoughtSummaryStatus("Thinking through phrasing")] }),
    end,
  ]);
  for (const [apiKind, bodyPayload, stream] of [
    ["chat", { model: "gemini-neon", thinking_level: 1, native_search: "auto", stream: false, messages: [{ role: "user", content: "Rewrite." }] }, false],
    ["chat", { model: "gemini-neon", thinking_level: 1, native_search: "auto", stream: true, messages: [{ role: "user", content: "Rewrite." }] }, true],
    ["responses", { model: "gemini-neon", thinking_level: 1, native_search: "auto", stream: false, input: "Rewrite." }, false],
    ["responses", { model: "gemini-neon", thinking_level: 1, native_search: "auto", stream: true, input: "Rewrite." }, true],
  ]) {
    const res = await f.request(apiKind, bodyPayload);
    assert.equal(res.status, 200, `${apiKind} stream=${stream}`);
    assert.equal(res.headers.get("x-gemini-grounding-verified"), "false", `${apiKind} stream=${stream} header`);
    if (!stream) {
      const json = await res.json();
      assert.deepEqual(json.native_search, {
        provider: "gemini",
        mode: "auto",
        evidence: "google_final_invocation_not_reported",
        grounding_verified: false,
        googleToolReported: false,
        googleToolStatusCount: 0,
        googleFinalInvocationCount: 0,
        revisionCount: 0,
        structuredCitationCount: 0,
        structuredSourceCount: 0,
        mappedAnnotationCount: 0,
        sources: [],
        sourceFormat: "answer_text; search_not_invoked",
      });
      if (apiKind === "chat") assert.equal(json.choices[0].message.annotations, undefined);
      else assert.deepEqual(json.output[0].content[0].annotations, []);
    } else {
      const raw = await res.text();
      assert.match(raw, /"mode":"auto"/);
      assert.match(raw, /"grounding_verified":false/);
      assert.match(raw, /"googleToolReported":false/);
      assert.match(raw, /"sourceFormat":"answer_text; search_not_invoked"/);
    }
  }

  // Same unsearched upstream under strict native_search: true fails closed with 502 NATIVE_SEARCH_NOT_OBSERVED
  const strictFail = await f.request("chat", { model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: "Rewrite." }] });
  assert.equal(strictFail.status, 502);
  assert.equal((await strictFail.json()).error.code, "NATIVE_SEARCH_NOT_OBSERVED");

  // Searched 200 OK under 'auto' and true
  f.setEvents([
    frame({
      text: "See Example Docs",
      tool: "google",
      thinking: 1,
      modelExtra: [
        citationMsg({ url: "https://example.org/docs", start: 4, end: 16, title: "Example Docs" }),
        webSourceMsg({ url: "https://example.org/docs", sourceTitle: "Example Docs" }),
      ],
    }),
    end,
  ]);
  for (const [val, expectedMode] of [["auto", "auto"], [true, "required"]]) {
    const res = await f.request("chat", { model: "gemini-neon", thinking_level: 1, native_search: val, messages: [{ role: "user", content: "Search docs" }] });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-gemini-grounding-verified"), "true");
    const json = await res.json();
    assert.equal(json.native_search.mode, expectedMode);
    assert.equal(json.native_search.grounding_verified, true);
    assert.equal(json.native_search.googleToolReported, true);
    assert.equal(json.native_search.evidence, "upstream_final_tool_invocation");
    assert.equal(json.native_search.sourceFormat, "url_citation_annotations");
    assert.equal(json.choices[0].message.annotations.length, 1);
  }

  // Verify >2 KiB SSE search response emits X-Gemini-Grounding-Verified: true before streaming headers commit
  f.setEvents([
    frame({
      text: "See Example Docs " + "a".repeat(2400),
      tool: "google",
      thinking: 1,
      modelExtra: [
        citationMsg({ url: "https://example.org/docs", start: 4, end: 16, title: "Example Docs" }),
        webSourceMsg({ url: "https://example.org/docs", sourceTitle: "Example Docs" }),
      ],
    }),
    end,
  ]);
  const longSse = await f.request("chat", { model: "gemini-neon", thinking_level: 1, native_search: true, stream: true, messages: [{ role: "user", content: "Search docs" }] });
  assert.equal(longSse.status, 200);
  assert.equal(longSse.headers.get("x-gemini-grounding-verified"), "true");
  assert.match(await longSse.text(), /"grounding_verified":true/);

  // Ambiguous Google traces without finalToolInvocations fail closed with 502 NATIVE_SEARCH_NOT_OBSERVED under 'auto'
  const googleRunningStatus = m(6, m(2, Buffer.concat([str(1, "google"), v(3, 1)])));
  for (const [label, events] of [
    ["google status without final report", [frame({ text: "Maybe searched", tool: null, thinking: 1, clientExtra: [googleRunningStatus] }), end]],
    ["citation without final report", [frame({ text: "See docs", tool: null, thinking: 1, modelExtra: [citationMsg({ url: "https://example.org/a", start: 0, end: 8 })] }), end]],
    ["webSource without final report", [frame({ text: "See docs", tool: null, thinking: 1, modelExtra: [webSourceMsg({ url: "https://example.org/a" })] }), end]],
    ["filtered IP-literal raw source without final report", [frame({ text: "See docs", tool: null, thinking: 1, modelExtra: [webSourceMsg({ url: "http://93.184.216.34/doc" })] }), end]],
    ["excludedUrl (forceAccount) without final report", [frame({ text: "See docs", tool: null, thinking: 1, modelExtra: [webSourceMsg({ url: "https://mail.google.com/a", forceAccount: true })] }), end]],
  ]) {
    f.setEvents(events);
    const res = await f.request("chat", { model: "gemini-neon", thinking_level: 1, native_search: "auto", messages: [{ role: "user", content: label }] });
    assert.equal(res.status, 502, `${label} must fail closed`);
    assert.equal((await res.json()).error.code, "NATIVE_SEARCH_NOT_OBSERVED");
  }

  // Foreign native tool under 'auto' still fails closed with 502 UNSUPPORTED_NATIVE_TOOL_REPORT
  f.setEvents([frame({ text: "Checked Gmail", tool: "gmail", thinking: 1 }), end]);
  const foreignRes = await f.request("chat", { model: "gemini-neon", thinking_level: 1, native_search: "auto", messages: [{ role: "user", content: "hi" }] });
  assert.equal(foreignRes.status, 502);
  assert.equal((await foreignRes.json()).error.code, "UNSUPPORTED_NATIVE_TOOL_REPORT");
});
