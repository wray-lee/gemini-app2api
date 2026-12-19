import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGateway } from "../src/gateway/app.mjs";
import { StateStore } from "../src/gateway/state.mjs";
import { Accounts } from "../src/gateway/accounts.mjs";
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
import { execFileSync } from "node:child_process";
import {
  INTERNAL_RAW_ANSWER,
  mapNativeSearchAnnotations,
  extractNativeSearchSources,
} from "../src/gateway/native-search-citations.mjs";
import { NativeDirectProvider } from "../src/native-provider.mjs";
const str = (n, value) => m(n, Buffer.from(value));
const citationMsg = ({ url, start, end, title } = {}) =>
  m(
    6,
    Buffer.concat([
      ...(start !== undefined ? [v(1, start)] : []),
      ...(end !== undefined ? [v(2, end)] : []),
      ...(url !== undefined ? [str(3, url)] : []),
      ...(title !== undefined ? [str(5, title)] : []),
    ]),
  );
const webSourceMsg = ({ url, sourceTitle, attributionTitle, forceAccount } = {}) =>
  m(
    14,
    Buffer.concat([
      ...(attributionTitle !== undefined ? [str(3, attributionTitle)] : []),
      ...(sourceTitle !== undefined ? [str(5, sourceTitle)] : []),
      m(
        8,
        Buffer.concat([
          str(1, url),
          ...(forceAccount !== undefined ? [v(2, Number(forceAccount))] : []),
        ]),
      ),
    ]),
  );
const frame = ({
  text = "Final source https://example.org/",
  tool = "google",
  complete = true,
  mode = 3,
  thinking = 2,
  attribution = undefined,
  id = "synthetic-response",
  modelExtra = [],
  clientExtra = [],
} = {}) => {
  const attrText =
    attribution !== undefined
      ? attribution
      : mode === 3
        ? "Used 4 Neon High model"
        : mode === 1
          ? "Used 4 Helium model"
          : null;
  return {
    type: "frame",
    bytes: m(
      1003,
      m(
        1,
        Buffer.concat([
          m(
            1,
            Buffer.concat([
              ...(id === null ? [] : [str(1, id)]),
              ...(text === null ? [] : [m(2, str(1, text))]),
              ...modelExtra,
            ]),
          ),
          ...(attrText ? [str(30, attrText)] : []),
          v(9, Number(complete)),
          v(41, mode),
          ...(thinking === null ? [] : [v(42, thinking)]),
          ...(tool ? [m(8, m(2, Buffer.concat([str(1, tool), v(3, 4)])))] : []),
          ...clientExtra,
        ]),
      ),
    ),
  };
};
const end = { type: "end", httpStatus: 200, grpcStatus: 0 };
async function setup(t, events = [frame({ text: "draft" }), frame(), end]) {
  const directory = fs.mkdtempSync(
    path.join(
      process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()),
      "native-api-fixture-",
    ),
  );
  const store = new StateStore({
    directory,
    adminPassword: "synthetic-search-api-password",
  });
  store.data.profile = {
    clientId: "synthetic-client",
    clientSecret: "synthetic-secret",
    scopes: [],
  };
  store.data.accounts = [
    {
      id: "acc-synthetic",
      enabled: true,
      status: "ready",
      refreshToken: "synthetic-refresh",
    },
  ];
  store.save();
  const seen = [];
  const app = createGateway({
    store,
    allowFailover: false,
    accounts: new Accounts(store, {
      refresh: async () => ({
        accessToken: "synthetic-token",
        expiresInSeconds: 3600,
      }),
    }),
    openTurn: (_token, options) => {
      seen.push(options);
      return {
        cancel() {},
        events: (async function* () {
          for (const event of events) {
            if (event instanceof Error) throw event;
            yield event;
          }
        })(),
      };
    },
  });
  const base = await app.listen({ host: "127.0.0.1", port: 0 }),
    key = store.createKey("synthetic");
  t.after(async () => {
    await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return {
    seen,
    store,
    request: (api, body) =>
      fetch(
        base + (api === "chat" ? "/v1/chat/completions" : "/v1/responses"),
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + key.key,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
      ),
  };
}
const body = (api, stream = false, extra = {}) => ({
  model: "gemini-argon",
  thinking_level: 2,
  native_search: true,
  stream,
  ...(api === "chat"
    ? {
        messages: [
          { role: "system", content: "Keep source URLs." },
          { role: "user", content: "Find public sources." },
        ],
      }
    : { instructions: "Keep source URLs.", input: "Find public sources." }),
  ...extra,
});
for (const api of ["chat", "responses"])
  for (const stream of [false, true])
    test(`native search HTTP ${api} ${stream ? "SSE" : "JSON"} preserves validated answer and typed evidence`, async (t) => {
      const f = await setup(t),
        r = await f.request(api, body(api, stream));
      assert.equal(r.status, 200);
      assert.equal(f.seen.length, 1);
      assert.equal(f.seen[0].allowNativeTools, true);
      assert.equal(f.seen[0].modeCategory, 3);
      assert.equal(f.seen[0].thinkingLevel, 2);
      assert.match(f.seen[0].messages[0].content, /Keep source URLs/);
      const raw = await r.text();
      assert.doesNotMatch(
        raw,
        /synthetic-response|"tool_calls"|"function_call"|"web_search_call"/,
      );
      let result;
      if (!stream) result = JSON.parse(raw);
      else {
        const events = raw
          .split("\n")
          .filter((x) => x.startsWith("data: "))
          .map((x) => x.slice(6));
        if (api === "chat") {
          assert.equal(events.at(-1), "[DONE]");
          const objects = events.slice(0, -1).map(JSON.parse);
          assert.equal(objects.filter((x) => x.native_search).length, 1);
          result = objects.find((x) => x.native_search);
        } else {
          const objects = events.map(JSON.parse);
          assert.equal(objects.at(-1).type, "response.completed");
          result = objects.at(-1).response;
        }
      }
      assert.equal(result.native_search.googleToolReported, true);
      assert.equal(result.native_search.provider, "gemini");
      assert.equal(result.native_search.revisionCount, 1);
      assert.equal(result.native_search.structuredCitationCount, 0);
      assert.equal(result.native_search.mappedAnnotationCount, 0);
      assert.deepEqual(result.native_search.sources, []);
      assert.equal(
        result.native_search.sourceFormat,
        "answer_text; no_public_web_annotations",
      );
      if (api === "chat" && !stream) {
        assert.equal(result.choices[0].message.annotations, undefined);
      } else if (api === "responses") {
        assert.deepEqual(result.output[0].content[0].annotations, []);
      }
      assert.match(raw, /Final source https/);
    });
test("native opt-in rejects mixed tools/history, invalid modes/types and oversize before transport", async (t) => {
  const f = await setup(t);
  for (const extra of [
    { native_search: "true" },
    { model: "gemini-flash-lite" },
    { model: "gemini-carbon" },
    { model: "gemini-helium", thinking_level: 4 },
    { thinking_level: 4 },
    { tool_choice: "none" },
    { parallel_tool_calls: false },
    { tools: [{ type: "function", function: { name: "x" } }] },
    { messages: [{ role: "tool", tool_call_id: "x", content: "x" }] },
    { messages: [{ role: "user", content: "x".repeat(16384) }] },
  ]) {
    const r = await f.request("chat", body("chat", false, extra));
    assert.ok(r.status >= 400 && r.status < 500);
    await r.text();
  }
  assert.equal(f.seen.length, 0);
  assert.throws(() =>
    normalizeResponsesRequest({
      input: "q",
      native_search: true,
      tools: [{ type: "web_search" }],
    }),
  );
  assert.throws(() =>
    normalizeResponsesRequest({
      native_search: true,
      input: [
        {
          type: "function_call",
          name: "x",
          call_id: "call_x",
          arguments: "{}",
        },
        { type: "function_call_output", call_id: "call_x", output: "x" },
      ],
    }),
  );
});
test("ordinary/default false requests retain original prompt and do not request native permission", async (t) => {
  const payload = { messages: [{ role: "user", content: "plain" }] };
  assert.deepEqual(
    normalizeChatRequest({ ...payload, native_search: false }),
    normalizeChatRequest(payload),
  );
  assert.deepEqual(
    buildCanonicalPrompt(
      normalizeChatRequest({ ...payload, native_search: false }),
    ),
    buildCanonicalPrompt(normalizeChatRequest(payload)),
  );
  const f = await setup(t, [frame({ tool: null }), end]);
  const r = await f.request("chat", { ...payload, native_search: false });
  assert.equal(r.status, 200);
  assert.equal(f.seen[0].allowNativeTools, undefined);
  assert.equal((await r.json()).native_search, undefined);
});
test("missing Google evidence, other tools and reset/permission failures withhold success JSON and SSE", async (t) => {
  const cases = [
    [[frame({ tool: null }), end], "NATIVE_SEARCH_NOT_OBSERVED"],
    [
      [frame({ tool: "other-private-tool" }), end],
      "UNSUPPORTED_NATIVE_TOOL_REPORT",
    ],
    [
      [
        frame(),
        Object.assign(Error("private"), { code: "NATIVE_STREAM_RESET" }),
      ],
      "NATIVE_STREAM_RESET",
    ],
    [[frame(), { ...end, grpcStatus: 9 }], "NATIVE_PRECONDITION_REQUIRED"],
    [[frame({ mode: 6 }), end], "MODEL_DOWNGRADE_REJECTED"],
  ];
  for (const [events, code] of cases)
    for (const api of ["chat", "responses"]) {
      const f = await setup(t, events),
        r = await f.request(api, body(api, true));
      assert.equal(r.status, 502);
      assert.match(r.headers.get("content-type"), /application\/json/);
      const raw = await r.text();
      assert.equal(JSON.parse(raw).error.code, code);
      assert.doesNotMatch(
        raw,
        /Final source|other-private-tool|googleToolReported|response\.completed|data:/,
      );
      assert.equal(f.seen.length, 1);
    }
});

test("native search medium effort keeps requested echo and resolved level 2", async (t) => {
  for (const api of ["chat", "responses"]) {
    const f = await setup(t);
    const request = body(api);
    delete request.thinking_level;
    Object.assign(
      request,
      api === "chat"
        ? { reasoning_effort: "medium" }
        : { reasoning: { effort: "medium" } },
    );
    const response = await f.request(api, request);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-requested-thinking-level"), "2");
    assert.equal(response.headers.get("x-thinking-level"), "2");
    assert.equal(response.headers.get("x-reasoning-effort"), "medium");
    assert.equal(f.seen[0].thinkingLevel, 2);
    const data = await response.json();
    assert.equal(data.native_search.googleToolReported, true);
    assert.equal(
      api === "chat" ? data.reasoning_effort : data.reasoning.effort,
      "medium",
    );
  }
});

test("mapNativeSearchAnnotations handles draft filtering, UTF-16 spans, sanitization, dedupe and 64 cap", () => {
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
      { frameIndex: 2, link: "https://example.org/a", startIndex: 0, endIndex: Buffer.byteLength("🌍") }, // distinct valid UTF-8 span for same URL is preserved
      { frameIndex: 2, link: "https://sub.example.org/page", startIndex: 1, endIndex: 4, untrustedHtmlTitle: "<b></b>" }, // unaligned byte offset -> literal URL fallback
      { frameIndex: 2, link: "https://oob.example.org/page", startIndex: 0, endIndex: 9999, untrustedHtmlTitle: "<b>OOB</b>" }, // out-of-bounds offset -> [len, len] fallback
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
  assert.equal(
    multibyte.slice(annotations[0].start_index, annotations[0].end_index),
    "Example",
  );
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

  // HTML tag stripping when falling back to untrustedHtmlTitle (no plain sourceTitle)
  const htmlOnly = mapNativeSearchAnnotations("Answer", {
    lastTextFrameIndex: 1,
    citations: [{ frameIndex: 1, link: "https://docs.example.org/", untrustedHtmlTitle: "<b>Docs</b> &amp; Guide\n" }],
    webSources: [],
  });
  assert.equal(htmlOnly[0].title, "Docs &amp; Guide");
  assert.deepEqual([htmlOnly[0].start_index, htmlOnly[0].end_index], [6, 6]);

  // Bounded cap <= 64
  const manyCitations = Array.from({ length: 80 }, (_, i) => ({
    frameIndex: 1,
    link: `https://example.org/p/${i}`,
    startIndex: 0,
    endIndex: 1,
    untrustedHtmlTitle: `Title ${i}`,
  }));
  const capped = mapNativeSearchAnnotations("Answer text", { lastTextFrameIndex: 1, citations: manyCitations, webSources: [] });
  assert.equal(capped.length, 64);
  const cappedSources = extractNativeSearchSources({ lastTextFrameIndex: 1, citations: manyCitations, webSources: [] });
  assert.equal(cappedSources.length, 64);
});

for (const api of ["chat", "responses"])
  for (const stream of [false, true])
    test(`native search HTTP ${api} ${stream ? "SSE" : "JSON"} emits url_citation annotations and sanitized sources`, async (t) => {
      const finalText = "Node.js docs at https://nodejs.org/api/ and Guide.";
      const events = [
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
      ];
      const f = await setup(t, events);
      const r = await f.request(api, body(api, stream));
      assert.equal(r.status, 200);
      const raw = await r.text();
      assert.doesNotMatch(raw, /stale-draft|private\.example\.org|<b>/);

      const expected = [
        { type: "url_citation", url: "https://nodejs.org/api/", title: "Node.js API", start_index: 0, end_index: 12 },
        { type: "url_citation", url: "https://guide.example.org/", title: "Public Guide", start_index: finalText.length, end_index: finalText.length },
      ];

      if (!stream) {
        const result = JSON.parse(raw);
        assert.equal(result.native_search.sourceFormat, "url_citation_annotations");
        assert.equal(result.native_search.mappedAnnotationCount, 2);
        assert.deepEqual(result.native_search.sources, [
          { url: "https://nodejs.org/api/", title: "Node.js API" },
          { url: "https://guide.example.org/", title: "Public Guide" },
        ]);
        if (api === "chat") {
          assert.deepEqual(
            result.choices[0].message.annotations,
            expected.map((a) => ({ type: "url_citation", url_citation: { url: a.url, title: a.title, start_index: a.start_index, end_index: a.end_index } })),
          );
        } else {
          assert.deepEqual(result.output[0].content[0].annotations, expected);
        }
      } else if (api === "chat") {
        const objects = raw.split("\n").filter((x) => x.startsWith("data: ") && x !== "data: [DONE]").map((x) => JSON.parse(x.slice(6)));
        const finishChunk = objects.find((x) => x.choices[0]?.finish_reason === "stop");
        assert.equal(finishChunk.native_search.sourceFormat, "url_citation_annotations");
        assert.equal(finishChunk.native_search.mappedAnnotationCount, 2);
        assert.deepEqual(
          finishChunk.choices[0].delta.annotations,
          expected.map((a) => ({ type: "url_citation", url_citation: { url: a.url, title: a.title, start_index: a.start_index, end_index: a.end_index } })),
        );
      } else {
        const objects = raw.split("\n").filter((x) => x.startsWith("data: ")).map((x) => JSON.parse(x.slice(6)));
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
    });

test("native search with only forceAccount webSource emits empty public annotations", async (t) => {
  const f = await setup(t, [
    frame({
      text: "Internal answer.",
      complete: true,
      modelExtra: [webSourceMsg({ url: "https://private.example.org/", sourceTitle: "Private", forceAccount: true })],
    }),
    end,
  ]);
  const r = await f.request("chat", body("chat", false));
  assert.equal(r.status, 200);
  const data = await r.json();
  assert.equal(data.choices[0].message.annotations, undefined);
  assert.equal(data.native_search.mappedAnnotationCount, 0);
  assert.deepEqual(data.native_search.sources, []);
  assert.equal(data.native_search.sourceFormat, "answer_text; no_public_web_annotations");
});

test("duplicate webSources and metadata frames apply deny-wins for forceAccount URLs across citations, sources, and titles", async (t) => {
  const secretUrl = "https://private-dup.example.org/item";
  const secretTitle = "Account Bound Title";

  // Unit cases: both source orders and earlier-frame vs trailing-frame duplicates.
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

  // HTTP cases: duplicate same-frame sources in both orders + trailing duplicate metadata frame across Chat & Responses.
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
          m(
            1,
            Buffer.concat([
              m(1, Buffer.concat([str(1, "synthetic-response"), webSourceMsg({ url: secretUrl, sourceTitle: secretTitle, forceAccount: true })])),
              str(30, "Used 4 Neon High model"),
              v(9, 1),
              v(41, 3),
              v(42, 2),
            ]),
          ),
        ),
      },
      end,
    ],
  ];

  for (const events of eventSets) {
    for (const kind of ["chat", "responses"]) {
      const f = await setup(t, events);
      const r = await f.request(kind, body(kind, false));
      assert.equal(r.status, 200);
      const data = await r.json();
      assert.equal(data.native_search.mappedAnnotationCount, 0);
      assert.deepEqual(data.native_search.sources, []);
      assert.equal(data.native_search.sourceFormat, "answer_text; no_public_web_annotations");
      if (kind === "chat") {
        assert.equal(data.choices[0].message.annotations, undefined);
      } else {
        assert.deepEqual(data.output[0].content[0].annotations, []);
      }
      assert.doesNotMatch(JSON.stringify(data), /private-dup\.example\.org|Account Bound Title/);
    }
  }
});

test("canonical URL identity enforces forceAccount exclusion, source title lookup, and dedup across host casing and default ports", async (t) => {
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

  const annotations = mapNativeSearchAnnotations(answer, report);
  assert.deepEqual(
    annotations.map((item) => ({ url: item.url, title: item.title })),
    [
      { url: "https://example.org:443/", title: "Canonical Root" },
      { url: "http://EXAMPLE.ORG/guide", title: "HTTP Guide" },
      { url: "https://example.org/Private", title: "Public Case Path" },
    ],
  );
  const sources = extractNativeSearchSources(report);
  assert.deepEqual(sources, [
    { url: "https://example.org:443/", title: "Canonical Root" },
    { url: "http://EXAMPLE.ORG/guide", title: "HTTP Guide" },
    { url: "https://example.org/Private", title: "Public Case Path" },
  ]);

  const events = [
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
  ];
  for (const kind of ["chat", "responses"]) {
    const f = await setup(t, events);
    const r = await f.request(kind, body(kind, false));
    assert.equal(r.status, 200);
    const data = await r.json();
    assert.deepEqual(data.native_search.sources, [
      { url: "https://example.org:443/", title: "Canonical Root" },
    ]);
    const serialized = JSON.stringify(data);
    assert.doesNotMatch(serialized, /private|Secret/);
  }
});

test("decoder-through-HTTP deny-wins blocks citation when forceAccount webSource uses trailing-dot or credentialed URL across Chat/Responses JSON/SSE", async (t) => {
  const answer = "Secret and Public docs.";
  const events = [
    frame({
      text: "draft",
      modelExtra: [
        webSourceMsg({ url: "https://example.org./cross-frame-private", sourceTitle: "Cross Frame Secret", forceAccount: true }),
      ],
    }),
    frame({
      text: answer,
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
  ];

  for (const kind of ["chat", "responses"]) {
    for (const stream of [false, true]) {
      const f = await setup(t, events);
      const res = await f.request(kind, body(kind, stream));
      assert.equal(res.status, 200);
      const raw = await res.text();
      assert.doesNotMatch(raw, /example\.org\/private|cross-frame-private|Secret Trailing Dot|Secret Cross Frame|Private Trailing Dot/);
      if (!stream) {
        const data = JSON.parse(raw);
        assert.deepEqual(data.native_search.sources, [{ url: "https://docs.example.org/public", title: "Public Doc" }]);
      } else if (kind === "chat") {
        const chunks = raw.split("\n").filter((x) => x.startsWith("data: ") && x !== "data: [DONE]").map((x) => JSON.parse(x.slice(6)));
        const finishChunk = chunks.find((x) => x.choices[0]?.finish_reason === "stop");
        assert.deepEqual(finishChunk.native_search.sources, [{ url: "https://docs.example.org/public", title: "Public Doc" }]);
      } else {
        const eventsOut = raw.split("\n").filter((x) => x.startsWith("data: ")).map((x) => JSON.parse(x.slice(6)));
        const completed = eventsOut.at(-1);
        assert.deepEqual(completed.response.native_search.sources, [{ url: "https://docs.example.org/public", title: "Public Doc" }]);
      }
    }
  }
});

test("gemini-helium native_search works across Chat and Responses (JSON + SSE) for thinking levels 0/1/2, 0->1 promotion, and citations", async (t) => {
  const answer = "Helium docs answer";
  const citeMeta = [
    citationMsg({ url: "https://docs.example.org/helium", start: 0, end: 13, title: "Helium Docs" }),
    webSourceMsg({ url: "https://docs.example.org/helium", sourceTitle: "Helium Docs", forceAccount: false }),
  ];
  for (const [effort, reqLevel, resolvedLevel] of [
    ["medium", 2, 2],
    ["low", 1, 1],
    ["none", 0, 1],
    ["none", 0, 0],
  ]) {
    for (const kind of ["chat", "responses"]) {
      for (const stream of [false, true]) {
        const f = await setup(t, [
          frame({ text: answer, mode: 1, thinking: resolvedLevel, modelExtra: citeMeta }),
          end,
        ]);
        const payload = kind === "chat"
          ? { model: "gemini-helium", native_search: true, stream, reasoning_effort: effort, messages: [{ role: "user", content: "Latest release?" }] }
          : { model: "gemini-helium", native_search: true, stream, reasoning: { effort }, input: "Latest release?" };
        const res = await f.request(kind, payload);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("x-native-mode"), "1");
        assert.equal(res.headers.get("x-requested-thinking-level"), String(reqLevel));
        assert.equal(res.headers.get("x-thinking-level"), String(resolvedLevel));
        assert.equal(res.headers.get("x-reasoning-effort"), effort);
        if (!stream) {
          const raw = await res.text();
          assert.doesNotMatch(raw, /Used 4 Helium model|"attribution"/);
          const data = JSON.parse(raw);
          assert.equal(data.model, "gemini-helium");
          assert.equal(data.native_search.googleToolReported, true);
          assert.equal(data.native_search.mappedAnnotationCount, 1);
          const annotations = kind === "chat"
            ? data.choices[0].message.annotations
            : data.output[0].content[0].annotations;
          assert.equal(annotations.length, 1);
          assert.equal(annotations[0].url_citation?.url ?? annotations[0].url, "https://docs.example.org/helium");
        } else {
          const raw = await res.text();
          assert.doesNotMatch(raw, /Used 4 Helium model|"attribution"/);
          if (kind === "chat") {
            const chunks = raw.split("\n").filter((x) => x.startsWith("data: ") && x !== "data: [DONE]").map((x) => JSON.parse(x.slice(6)));
            const annotatedDelta = chunks.find((x) => Array.isArray(x.choices[0]?.delta?.annotations) && x.choices[0].delta.annotations.length > 0);
            assert.ok(annotatedDelta, "Chat SSE must emit delta.annotations");
            assert.equal(annotatedDelta.choices[0].delta.annotations[0].url_citation.url, "https://docs.example.org/helium");
            const finishChunk = chunks.find((x) => x.choices[0]?.finish_reason === "stop");
            assert.equal(finishChunk.model, "gemini-helium");
            assert.equal(finishChunk.native_search.googleToolReported, true);
          } else {
            const eventsOut = raw.split("\n").filter((x) => x.startsWith("data: ")).map((x) => JSON.parse(x.slice(6)));
            assert.ok(eventsOut.some((ev) => ev.type === "response.output_text.annotation.added" && ev.annotation?.url === "https://docs.example.org/helium"));
            const completed = eventsOut.at(-1);
            assert.equal(completed.response.model, "gemini-helium");
            assert.equal(completed.response.native_search.googleToolReported, true);
          }
        }
        assert.equal(f.seen.at(-1).modeCategory, 1);
        assert.equal(f.seen.at(-1).thinkingLevel, reqLevel);
        assert.equal(f.seen.at(-1).allowNativeTools, true);
      }
    }
  }
});

test("gemini-neon (and gemini-argon alias) native_search works across Chat and Responses (JSON + SSE) for thinking levels 0/1/2, 0->1 promotion, and citations", async (t) => {
  const answer = "Neon docs answer";
  const citeMeta = [
    citationMsg({ url: "https://docs.example.org/neon", start: 0, end: 9, title: "Neon Docs" }),
    webSourceMsg({ url: "https://docs.example.org/neon", sourceTitle: "Neon Docs", forceAccount: false }),
  ];
  for (const [requestedModel, effort, reqLevel, resolvedLevel, attribution] of [
    ["gemini-neon", "medium", 2, 2, "Used 4 Neon High model"],
    ["gemini-neon", "low", 1, 1, "Used 4 Neon model"],
    ["gemini-neon", "none", 0, 1, "Used 4 Neon model"],
    ["gemini-neon", "minimal", 0, 0, "Used 4 Neon model"],
    ["gemini-argon", "low", 1, 1, "Used 4 Neon model"],
    ["gemini-argon", "none", 0, 1, "Used 4 Neon model"],
  ]) {
    for (const kind of ["chat", "responses"]) {
      for (const stream of [false, true]) {
        const f = await setup(t, [
          frame({ text: answer, mode: 3, thinking: resolvedLevel, attribution, modelExtra: citeMeta }),
          end,
        ]);
        const payload = kind === "chat"
          ? { model: requestedModel, native_search: true, stream, reasoning_effort: effort, messages: [{ role: "user", content: "Latest release?" }] }
          : { model: requestedModel, native_search: true, stream, reasoning: { effort }, input: "Latest release?" };
        const res = await f.request(kind, payload);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("x-native-mode"), "3");
        assert.equal(res.headers.get("x-requested-thinking-level"), String(reqLevel));
        assert.equal(res.headers.get("x-thinking-level"), String(resolvedLevel));
        assert.equal(res.headers.get("x-reasoning-effort"), effort);
        const raw = await res.text();
        assert.doesNotMatch(raw, /Used 4 Neon(?: High)? model|"attribution"/);
        if (!stream) {
          const data = JSON.parse(raw);
          assert.equal(data.model, "gemini-neon");
          assert.equal(data.native_search.googleToolReported, true);
          assert.equal(data.native_search.mappedAnnotationCount, 1);
          const annotations = kind === "chat"
            ? data.choices[0].message.annotations
            : data.output[0].content[0].annotations;
          assert.equal(annotations.length, 1);
          assert.equal(annotations[0].url_citation?.url ?? annotations[0].url, "https://docs.example.org/neon");
        } else if (kind === "chat") {
          const chunks = raw.split("\n").filter((x) => x.startsWith("data: ") && x !== "data: [DONE]").map((x) => JSON.parse(x.slice(6)));
          const annotatedDelta = chunks.find((x) => Array.isArray(x.choices[0]?.delta?.annotations) && x.choices[0].delta.annotations.length > 0);
          assert.ok(annotatedDelta, "Chat SSE must emit delta.annotations");
          assert.equal(annotatedDelta.choices[0].delta.annotations[0].url_citation.url, "https://docs.example.org/neon");
          const finishChunk = chunks.find((x) => x.choices[0]?.finish_reason === "stop");
          assert.equal(finishChunk.model, "gemini-neon");
          assert.equal(finishChunk.native_search.googleToolReported, true);
        } else {
          const eventsOut = raw.split("\n").filter((x) => x.startsWith("data: ")).map((x) => JSON.parse(x.slice(6)));
          assert.ok(eventsOut.some((ev) => ev.type === "response.output_text.annotation.added" && ev.annotation?.url === "https://docs.example.org/neon"));
          const completed = eventsOut.at(-1);
          assert.equal(completed.response.model, "gemini-neon");
          assert.equal(completed.response.native_search.googleToolReported, true);
        }
        assert.equal(f.seen.at(-1).modeCategory, 3);
        assert.equal(f.seen.at(-1).thinkingLevel, reqLevel);
        assert.equal(f.seen.at(-1).allowNativeTools, true);
      }
    }
  }

  // Unexpected thinking promotion (e.g. requested 0 -> resolved 2, or requested 1 -> resolved 2) fails closed with 502.
  for (const [reqLevel, resolvedLevel] of [[0, 2], [1, 2], [1, 0]]) {
    const f = await setup(t, [
      frame({ text: "Leaked neon mismatch", mode: 3, thinking: resolvedLevel, attribution: "Used 4 Neon model" }),
      end,
    ]);
    const res = await f.request("chat", {
      model: "gemini-neon",
      native_search: true,
      thinking_level: reqLevel,
      messages: [{ role: "user", content: "Check level mismatch" }],
    });
    assert.equal(res.status, 502, `neon ${reqLevel}->${resolvedLevel}`);
    const raw = await res.text();
    assert.equal(JSON.parse(raw).error.code, "NATIVE_THINKING_MISMATCH");
    assert.doesNotMatch(raw, /Leaked neon mismatch/);
  }
});

test("gemini-helium native_search fails closed on wrong mode, wrong attribution, or missing attribution across JSON and SSE", async (t) => {
  const cases = [
    { label: "wrong mode 3", frameOpts: { mode: 3, thinking: 2, attribution: "Used 4 Neon High model" } },
    { label: "mode 1 with Neon attribution", frameOpts: { mode: 1, thinking: 2, attribution: "Used 4 Neon High model" } },
    { label: "mode 1 with legacy Flash attribution", frameOpts: { mode: 1, thinking: 2, attribution: "Used 3.5 Flash model" } },
    { label: "mode 1 with missing attribution", frameOpts: { mode: 1, thinking: 2, attribution: null } },
  ];
  for (const { label, frameOpts } of cases) {
    for (const kind of ["chat", "responses"]) {
      for (const stream of [false, true]) {
        const f = await setup(t, [
          frame({
            text: "Leaked helium text should never be released",
            ...frameOpts,
            modelExtra: [
              citationMsg({ url: "https://docs.example.org/leaked", start: 0, end: 6, title: "Leaked" }),
            ],
          }),
          end,
        ]);
        const payload = kind === "chat"
          ? { model: "gemini-helium", native_search: true, stream, messages: [{ role: "user", content: "Check attribution" }] }
          : { model: "gemini-helium", native_search: true, stream, input: "Check attribution" };
        const res = await f.request(kind, payload);
        assert.equal(res.status, 502, `${label} (${kind}, stream=${stream})`);
        const raw = await res.text();
        assert.equal(JSON.parse(raw).error.code, "MODEL_DOWNGRADE_REJECTED", label);
        assert.doesNotMatch(raw, /Leaked helium text|docs\.example\.org\/leaked/);
      }
    }
  }
});

test("native_search propagates internal attribution and passive quota without exposing attribution publicly, preserves 429/422 statuses, rotates on quota failover, and requires observed completion", async (t) => {
  const floatField = (n, val) => { const b = Buffer.alloc(4); b.writeFloatLE(val); return Buffer.concat([Buffer.from([n * 8 + 5]), b]); };
  const passiveQuotaField = m(20, m(1, Buffer.concat([v(2, 1), v(4, 50), m(5, v(1, 1700000000)), floatField(7, 2), floatField(8, 8)])));

  for (const [model, mode, attr] of [
    ["gemini-neon", 3, "Used 4 Neon High model"],
    ["gemini-helium", 1, "Used 4 Helium model"],
  ]) {
    const f = await setup(t, [
      frame({ text: `Verified ${model} answer`, mode, thinking: 2, attribution: attr, clientExtra: [passiveQuotaField] }),
      end,
    ]);
    const res = await f.request("chat", {
      model,
      native_search: true,
      messages: [{ role: "user", content: "Verify state" }],
    });
    assert.equal(res.status, 200);
    const raw = await res.text();
    assert.doesNotMatch(raw, /Used 4 (Neon High|Helium) model|"attribution"/);
    const saved = f.store.data.accounts[0];
    assert.equal(saved.providerStates?.[model]?.state, "verified");
    assert.equal(saved.providerStates?.[model]?.mode, mode);
    assert.equal(saved.providerStates?.[model]?.attributionVerified, true);
    assert.equal(saved.quota?.budgets?.[0]?.available, 2);
  }

  // Quota downgrade reason 8 -> 429 NATIVE_QUOTA_INSUFFICIENT (relies on errorStatus propagation)
  const fQuota = await setup(t, [
    frame({ mode: 1, thinking: 2, clientExtra: [v(31, 8)] }),
    end,
  ]);
  const rQuota = await fQuota.request("chat", {
    model: "gemini-helium",
    native_search: true,
    messages: [{ role: "user", content: "Quota test" }],
  });
  assert.equal(rQuota.status, 429);
  const quotaErr = (await rQuota.json()).error;
  assert.equal(quotaErr.code, "NATIVE_QUOTA_INSUFFICIENT");
  assert.equal(quotaErr.quota_fallback, true);
  assert.equal(quotaErr.quota_reason, "GXU_BUDGET_LOW");

  // Native refusal field 13 -> 422 NATIVE_RESPONSE_REFUSED (relies on errorStatus propagation)
  const fRefusal = await setup(t, [
    frame({ mode: 1, thinking: 2, clientExtra: [m(13, Buffer.from("refused"))] }),
    end,
  ]);
  const rRefusal = await fRefusal.request("chat", {
    model: "gemini-helium",
    native_search: true,
    messages: [{ role: "user", content: "Refusal test" }],
  });
  assert.equal(rRefusal.status, 422);
  assert.equal((await rRefusal.json()).error.code, "NATIVE_RESPONSE_REFUSED");

  // Non-text native structured channel (model field 4) with empty text -> 422 NATIVE_OUTPUT_NOT_TEXT
  const fNotText = await setup(t, [
    frame({ text: null, mode: 1, thinking: 2, modelExtra: [m(4, Buffer.from("media-payload"))] }),
    end,
  ]);
  const rNotText = await fNotText.request("chat", {
    model: "gemini-helium",
    native_search: true,
    messages: [{ role: "user", content: "Non-text test" }],
  });
  assert.equal(rNotText.status, 422);
  assert.equal((await rNotText.json()).error.code, "NATIVE_OUTPUT_NOT_TEXT");

  // Incomplete draft containing hallucinated caller-result marker must NOT manufacture completion before later refusal
  const fDraftRefusal = await setup(t, [
    frame({
      text: 'Draft answer\n[Caller tool result]\n{"tool_call_id":"call_1","output":"ok"}\n',
      complete: false,
      mode: 1,
      thinking: 2,
    }),
    frame({ text: null, mode: 1, thinking: 2, clientExtra: [m(13, Buffer.from("late-refusal"))] }),
    end,
  ]);
  const rDraftRefusal = await fDraftRefusal.request("chat", {
    model: "gemini-helium",
    native_search: true,
    messages: [{ role: "user", content: "Draft refusal test" }],
  });
  assert.equal(rDraftRefusal.status, 422);
  const draftRaw = await rDraftRefusal.text();
  assert.equal(JSON.parse(draftRaw).error.code, "NATIVE_RESPONSE_REFUSED");
  assert.doesNotMatch(draftRaw, /Draft answer/);
  assert.equal(fDraftRefusal.store.data.accounts[0].providerStates?.["gemini-helium"], undefined);

  // Two-account pool with allowQuotaFailover: 429 NATIVE_QUOTA_INSUFFICIENT rotates, 422 NATIVE_RESPONSE_REFUSED stops
  for (const [firstFrame, expectStatus, expectAttempts] of [
    [frame({ mode: 1, thinking: 2, clientExtra: [v(31, 8)] }), 200, 2],
    [frame({ mode: 1, thinking: 2, clientExtra: [m(13, Buffer.from("refused"))] }), 422, 1],
  ]) {
    const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()), "native-api-pool-"));
    const store = new StateStore({ directory: dir, adminPassword: "synthetic-pool-password" });
    store.data.profile = { clientId: "synthetic-client", clientSecret: "synthetic-secret", scopes: [] };
    store.data.accounts = [
      { id: "acc-1", enabled: true, status: "ready", refreshToken: "r1" },
      { id: "acc-2", enabled: true, status: "ready", refreshToken: "r2" },
    ];
    store.save();
    let attempts = 0;
    const app = createGateway({
      store,
      allowFailover: false,
      allowQuotaFailover: true,
      accounts: new Accounts(store, { refresh: async () => ({ accessToken: "synthetic-token", expiresInSeconds: 3600 }) }),
      openTurn: () => {
        const turnEvents = attempts++ === 0
          ? [firstFrame, end]
          : [frame({ text: "Failover helium answer", mode: 1, thinking: 2 }), end];
        return { cancel() {}, events: (async function* () { yield* turnEvents; })() };
      },
    });
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const key = store.createKey("synthetic");
    t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const res = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer " + key.key, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-helium", native_search: true, messages: [{ role: "user", content: "Pool test" }] }),
    });
    assert.equal(res.status, expectStatus);
    assert.equal(attempts, expectAttempts);
    await res.text();
  }
});

test("native_search supports static user images across Chat/Responses JSON/SSE with real wire encoding, blobCache reuse, remote opt-in, 16 KiB post-download cap, stale-blob retry, and fail-closed evidence", async (t) => {
  const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082", "hex");
  const JPEG = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDi6KKK+ZP3E//Z", "base64");
  const WEBP = Buffer.from("UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=", "base64");
  const pngUrl = `data:image/png;base64,${PNG.toString("base64")}`;
  const jpegUrl = `data:image/jpeg;base64,${JPEG.toString("base64")}`;
  const fieldOf = (bytes, n) => parse(bytes).find((x) => x.number === n)?.payload;

  const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()), "native-search-img-"));
  const store = new StateStore({ directory: dir, adminPassword: "synthetic-search-img-pw" });
  store.data.profile = { clientId: "synthetic-client", clientSecret: "synthetic-secret", scopes: [] };
  store.data.accounts = [{ id: "acc-img-1", enabled: true, status: "ready", refreshToken: "r1" }];
  store.save();

  let uploadCalls = 0;
  let downloadCalls = 0;
  let openCalls = 0;
  const seenOpen = [];
  let nextOpenHandler = null;
  let nextDownloadImage = { data: PNG, mimeType: "image/png", width: 1, height: 1 };

  const app = createGateway({
    store,
    allowFailover: false,
    accounts: new Accounts(store, { refresh: async () => ({ accessToken: "synthetic-access", expiresInSeconds: 3600 }) }),
    downloadImages: async (imgs) => {
      downloadCalls++;
      return imgs.map((img) => (img.url ? { ...nextDownloadImage } : img));
    },
    uploadImages: async (_token, imgs) =>
      imgs.map((img) => ({ blobId: `search_blob_${++uploadCalls}`, mimeType: img.mimeType })),
    openTurn: (_token, options) => {
      openCalls++;
      seenOpen.push(options);
      // Verify real wire codec accepts these exact options and encodes blobs + allowNativeTools together.
      const wire = buildConsumerToolInitial({
        userText: options.messages[0].content,
        images: options.images,
        modeCategory: options.modeCategory,
        thinkingLevel: options.thinkingLevel,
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
          yield frame({
            text: "Found match from image search.",
            mode: options.modeCategory,
            thinking: options.thinkingLevel,
            attribution: options.modeCategory === 3 ? "Used 4 Neon model" : "Used 4 Helium model",
            modelExtra: citeMeta,
          });
          yield end;
        })(),
      };
    },
  });
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const key = store.createKey("synthetic");
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const callApi = (api, payload) =>
    fetch(base + (api === "chat" ? "/v1/chat/completions" : "/v1/responses"), {
      method: "POST",
      headers: { Authorization: "Bearer " + key.key, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

  // 1. Chat JSON with 2 static images (PNG + JPEG) uploads both in order and returns citations + image token usage.
  const r1 = await callApi("chat", {
    model: "gemini-neon",
    reasoning_effort: "low",
    native_search: true,
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "Identify these two images via search" },
        { type: "image_url", image_url: { url: pngUrl } },
        { type: "image_url", image_url: { url: jpegUrl } },
      ],
    }],
  });
  assert.equal(r1.status, 200);
  const d1 = await r1.json();
  assert.equal(d1.native_search.googleToolReported, true);
  assert.equal(d1.native_search.mappedAnnotationCount, 1);
  assert.equal(d1.choices[0].message.annotations[0].url_citation.url, "https://docs.example.org/img-search");
  assert.ok(d1.usage.prompt_tokens >= 2 * 258, "prompt_tokens must include 258 per image");
  assert.equal(uploadCalls, 2);
  assert.equal(seenOpen.at(-1).allowNativeTools, true);
  assert.equal(seenOpen.at(-1).nativeToolMode, "google");
  assert.equal(seenOpen.at(-1).temporaryChat, true);
  assert.deepEqual(seenOpen.at(-1).images, [
    { blobId: "search_blob_1", mimeType: "image/png" },
    { blobId: "search_blob_2", mimeType: "image/jpeg" },
  ]);
  assert.match(seenOpen.at(-1).messages[0].content, /Google Search[\s\S]*image-1\.png[\s\S]*image-2\.jpg/);

  // 2. Responses SSE with same PNG reuses provider's per-account blobCache (0 new uploads!).
  const r2 = await callApi("responses", {
    model: "gemini-helium",
    reasoning: { effort: "low" },
    native_search: true,
    stream: true,
    input: [{
      role: "user",
      content: [
        { type: "input_text", text: "Search for this PNG" },
        { type: "input_image", image_url: pngUrl },
      ],
    }],
  });
  assert.equal(r2.status, 200);
  const raw2 = await r2.text();
  assert.match(raw2, /response\.output_text\.annotation\.added/);
  assert.equal(uploadCalls, 2, "must reuse cached blob on same account instead of re-uploading");
  assert.deepEqual(seenOpen.at(-1).images, [{ blobId: "search_blob_1", mimeType: "image/png" }]);

  // 3. Stale cached blob retries ONCE with fresh upload and resets diagnosticTransport counters cleanly.
  let staleAttempts = 0;
  nextOpenHandler = (options) => {
    staleAttempts++;
    if (staleAttempts === 1) {
      return {
        cancel() {},
        events: (async function* () {
          yield { type: "end", httpStatus: 400, grpcStatus: 3 };
        })(),
      };
    }
    return {
      cancel() {},
      events: (async function* () {
        yield frame({ text: "Recovered after stale blob.", mode: 3, thinking: 1, attribution: "Used 4 Neon model" });
        yield end;
      })(),
    };
  };
  const rStale = await callApi("chat", {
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
  assert.deepEqual(seenOpen.at(-1).images, [{ blobId: "search_blob_3", mimeType: "image/png" }]);

  // 4. Missing Google evidence with image fails closed (502) in JSON & SSE without triggering stale-blob retry or leaking output.
  for (const stream of [false, true]) {
    const uploadsBefore = uploadCalls;
    const opensBefore = openCalls;
    nextOpenHandler = () => ({
      cancel() {},
      events: (async function* () {
        yield frame({ text: "Unverified search leak", tool: null, mode: 3, thinking: 1, attribution: "Used 4 Neon model" });
        yield end;
      })(),
    });
    const rNoGoogle = await callApi("chat", {
      model: "gemini-neon",
      thinking_level: 1,
      native_search: true,
      stream,
      messages: [{ role: "user", content: [{ type: "text", text: "No evidence" }, { type: "image_url", image_url: { url: pngUrl } }] }],
    });
    nextOpenHandler = null;
    assert.equal(rNoGoogle.status, 502);
    const errRaw = await rNoGoogle.text();
    assert.equal(JSON.parse(errRaw).error.code, "NATIVE_SEARCH_NOT_OBSERVED");
    assert.doesNotMatch(errRaw, /Unverified search leak/);
    assert.equal(uploadCalls, uploadsBefore, "missing Google evidence is NOT a stale blob");
    assert.equal(openCalls, opensBefore + 1);
  }

  // 4b. Frame 1 rejected by diagnostic observer (e.g. foreign tool + malformed metadata) on a cached blob
  //     must NEVER be misclassified as a stale blob or retried with wiped foreign-tool evidence (JSON & SSE).
  for (const stream of [false, true]) {
    const uploadsBefore = uploadCalls;
    const opensBefore = openCalls;
    nextOpenHandler = () => ({
      cancel() {},
      events: (async function* () {
        // Frame 1 has foreign tool ("gmail") + malformed citation field (wire type 0 instead of 2 on field 6 -> INVALID_NATIVE_RESPONSE).
        yield frame({
          text: "Foreign tool frame leak",
          tool: "gmail",
          mode: 3,
          thinking: 1,
          attribution: "Used 4 Neon model",
          modelExtra: [v(6, 1)],
        });
        yield end;
      })(),
    });
    const rForeignFrame = await callApi("chat", {
      model: "gemini-neon",
      thinking_level: 1,
      native_search: true,
      stream,
      messages: [{ role: "user", content: [{ type: "text", text: "Foreign frame on cached blob" }, { type: "image_url", image_url: { url: pngUrl } }] }],
    });
    nextOpenHandler = null;
    assert.equal(rForeignFrame.status, 502);
    const foreignRaw = await rForeignFrame.text();
    assert.equal(JSON.parse(foreignRaw).error.code, "UNSUPPORTED_NATIVE_TOOL_REPORT");
    assert.doesNotMatch(foreignRaw, /Foreign tool frame leak/);
    assert.equal(uploadCalls, uploadsBefore, "diagnostic frame rejection must NOT trigger blob re-upload");
    assert.equal(openCalls, opensBefore + 1, "diagnostic frame rejection must NOT retry a second turn");
  }

  // 5. Remote image URL stays blocked with 403 REMOTE_IMAGES_DISABLED when allowRemoteImages is false (0 downloads/uploads/opens).
  const dlBefore = downloadCalls, ulBefore = uploadCalls, opBefore = openCalls;
  const rRemoteOff = await callApi("chat", {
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

  // 6. With allowRemoteImages enabled, remote image downloads, updates .image -> .webp, preserves Google Search instruction,
  //    and re-checks final 16 KiB UTF-8 text cap post-download.
  store.updateSettings({ allowRemoteImages: true });
  nextDownloadImage = { data: WEBP, mimeType: "image/webp", width: 1, height: 1 };
  const rRemoteOn = await callApi("chat", {
    model: "gemini-neon",
    thinking_level: 1,
    native_search: true,
    messages: [{ role: "user", content: [{ type: "text", text: "Check remote webp" }, { type: "image_url", image_url: { url: "https://example.org/pic" } }] }],
  });
  assert.equal(rRemoteOn.status, 200);
  assert.equal(downloadCalls, dlBefore + 1);
  assert.match(seenOpen.at(-1).messages[0].content, /Google Search[\s\S]*image-1\.webp/);
  assert.equal(seenOpen.at(-1).messages[0].content.includes("https://example.org/pic"), false, "never leak source URL into query");
  assert.equal(seenOpen.at(-1).images[0].mimeType, "image/webp");

  // Multi-byte UTF-8 prompt right above 16 KiB with image rejects 413 before transport.
  const oversizeUtf8 = "中".repeat(5462); // 16,386 UTF-8 bytes > 16 KiB
  const opBeforeOver = openCalls;
  const rOver = await callApi("chat", {
    model: "gemini-neon",
    thinking_level: 1,
    native_search: true,
    messages: [{ role: "user", content: [{ type: "text", text: oversizeUtf8 }, { type: "image_url", image_url: { url: pngUrl } }] }],
  });
  assert.equal(rOver.status, 413);
  assert.equal((await rOver.json()).error.code, "NATIVE_SEARCH_PROMPT_TOO_LARGE");
  assert.equal(openCalls, opBeforeOver);
});

test("Issues #29 & #30 HTTP integration: field-8 thought summary, [span_N] stripping, url_citation remapping, and incremental NativeDirectProvider monotonicity", async (t) => {
  const thoughtSummaryStatus = (text) => {
    const buf = Buffer.from(text, "utf8");
    return m(8, Buffer.concat([m(1, buf), m(6, m(1, buf))]));
  };
  const googleFinalStatus = m(8, m(2, Buffer.concat([m(1, Buffer.from("google")), v(3, 2)])));

  const buildCustomFrame = ({ text, mode = 3, thinking = 1, attribution = "Used 4 Neon model", statuses = [], modelExtra = [], complete = true }) =>
    m(
      1003,
      m(
        1,
        Buffer.concat([
          m(1, Buffer.concat([m(1, Buffer.from("resp-29-30")), m(2, m(1, Buffer.from(text))), ...modelExtra])),
          ...statuses,
          m(30, Buffer.from(attribution)),
          v(9, complete ? 1 : 0),
          v(11, 0),
          v(31, 0),
          v(41, mode),
          v(42, thinking),
        ]),
      ),
    );

  // 1. Unit-check 3-state citation mapper: unmappable rawAnswer falls back safely (never uses shifted raw indices)
  const unmappableReport = {
    lastTextFrameIndex: 1,
    citations: [{ frameIndex: 1, link: "https://example.org/u", startIndex: 0, endIndex: 12, title: "Doc" }],
    webSources: [],
  };
  Object.defineProperty(unmappableReport, INTERNAL_RAW_ANSWER, {
    value: "Completely different raw text without matching stripped output",
    enumerable: false,
  });
  // Verify non-enumerable Symbol does not copy on object spread
  assert.equal({ ...unmappableReport }[INTERNAL_RAW_ANSWER], undefined);
  const unmappableAnns = mapNativeSearchAnnotations("Clean final text", unmappableReport);
  assert.deepEqual(unmappableAnns, [
    { type: "url_citation", url: "https://example.org/u", title: "Doc", start_index: 16, end_index: 16 },
  ]);

  // 2. HTTP Gateway tests for #30 (Neon field-8 thought summary) and #29 ([span_N] stripping + citation alignment)
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "native-search-29-30-"));
  const store = new StateStore({ directory: dir, adminPassword: "synthetic-29-30-pw" });
  store.data.profile = { clientId: "synthetic-client", clientSecret: "synthetic-secret", scopes: [] };
  store.data.accounts = [{ id: "acc-29-30", enabled: true, status: "ready", refreshToken: "r1" }];
  store.save();

  let scenario = "neon_thought_only";
  const rawSpanText = "[span_0](start_span)中文🎉 Release notes:[span_0](end_span) keep `[span_9](start_span)` and [span_1](start_span)updated API.[span_1](end_span)";
  const expectedCleanText = "中文🎉 Release notes: keep `[span_9](start_span)` and updated API.";
  const rawSpanBuf = Buffer.from(rawSpanText, "utf8");
  const citeStartByte = rawSpanBuf.indexOf(Buffer.from("[span_1](start_span)", "utf8"));
  const citeEndByte = rawSpanBuf.length;

  const app = createGateway({
    store,
    allowFailover: false,
    accounts: new Accounts(store, { refresh: async () => ({ accessToken: "synthetic-access", expiresInSeconds: 3600 }) }),
    openTurn: () => {
      if (scenario === "neon_thought_only") {
        return {
          cancel() {},
          events: (async function* () {
            yield {
              type: "frame",
              bytes: buildCustomFrame({
                text: "Secret unsearched answer",
                statuses: [thoughtSummaryStatus("Thinking through the prompt")],
              }),
            };
            yield { type: "end", httpStatus: 200, grpcStatus: 0 };
          })(),
        };
      }
      if (scenario === "neon_thought_plus_google") {
        return {
          cancel() {},
          events: (async function* () {
            yield {
              type: "frame",
              bytes: buildCustomFrame({
                text: "Verified searched answer",
                statuses: [thoughtSummaryStatus("Thinking through the prompt"), googleFinalStatus],
              }),
            };
            yield { type: "end", httpStatus: 200, grpcStatus: 0 };
          })(),
        };
      }
      if (scenario === "neon_unclassified_field8") {
        return {
          cancel() {},
          events: (async function* () {
            yield {
              type: "frame",
              bytes: buildCustomFrame({
                text: "Should stay blocked",
                statuses: [m(8, m(1, Buffer.from("Bare unknown field 8")))],
              }),
            };
            yield { type: "end", httpStatus: 200, grpcStatus: 0 };
          })(),
        };
      }
      // scenario === "helium_span_markers"
      return {
        cancel() {},
        events: (async function* () {
          yield {
            type: "frame",
            bytes: buildCustomFrame({
              text: rawSpanText,
              mode: 1,
              thinking: 1,
              attribution: "Used 4 Helium model",
              statuses: [googleFinalStatus],
              modelExtra: [
                citationMsg({ url: "https://example.org/release", start: citeStartByte, end: citeEndByte, title: "Release Notes" }),
                webSourceMsg({ url: "https://example.org/release", sourceTitle: "Release Notes", forceAccount: false }),
              ],
            }),
          };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        })(),
      };
    },
  });
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const key = store.createKey("synthetic");
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const callApi = (api, payload) =>
    fetch(base + (api === "chat" ? "/v1/chat/completions" : "/v1/responses"), {
      method: "POST",
      headers: { Authorization: "Bearer " + key.key, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

  // #30a: benign field-8 without google invocation -> 502 NATIVE_SEARCH_NOT_OBSERVED with zero text leak (Chat & Responses, JSON & SSE)
  scenario = "neon_thought_only";
  for (const [api, stream] of [["chat", false], ["chat", true], ["responses", false], ["responses", true]]) {
    const res = await callApi(api, {
      model: "gemini-neon",
      thinking_level: 1,
      native_search: true,
      stream,
      ...(api === "chat" ? { messages: [{ role: "user", content: "Rewrite this" }] } : { input: "Rewrite this" }),
    });
    assert.equal(res.status, 502);
    const bodyText = await res.text();
    assert.equal(JSON.parse(bodyText).error.code, "NATIVE_SEARCH_NOT_OBSERVED");
    assert.doesNotMatch(bodyText, /Secret unsearched answer/);
  }

  // #30b: benign field-8 + google invocation -> 200 OK
  scenario = "neon_thought_plus_google";
  const okRes = await callApi("chat", {
    model: "gemini-neon",
    thinking_level: 1,
    native_search: true,
    messages: [{ role: "user", content: "Search something" }],
  });
  assert.equal(okRes.status, 200);
  assert.equal((await okRes.json()).choices[0].message.content, "Verified searched answer");

  // #30c: unclassified field-8 stays 502 UNSUPPORTED_NATIVE_TOOL_REPORT
  scenario = "neon_unclassified_field8";
  const badRes = await callApi("chat", {
    model: "gemini-neon",
    thinking_level: 1,
    native_search: true,
    messages: [{ role: "user", content: "Check fail closed" }],
  });
  assert.equal(badRes.status, 502);
  assert.equal((await badRes.json()).error.code, "UNSUPPORTED_NATIVE_TOOL_REPORT");

  // #29: Helium level 1 strips [span_N] markers cleanly and aligns url_citation offsets across Chat & Responses (JSON & SSE)
  scenario = "helium_span_markers";
  const expectedCiteStart = expectedCleanText.indexOf("updated API.");
  const expectedCiteEnd = expectedCleanText.length;

  const chatJsonRes = await callApi("chat", {
    model: "gemini-helium",
    thinking_level: 1,
    native_search: true,
    messages: [{ role: "user", content: "Summarize release notes" }],
  });
  assert.equal(chatJsonRes.status, 200);
  const chatJson = await chatJsonRes.json();
  assert.equal(chatJson.choices[0].message.content, expectedCleanText);
  assert.deepEqual(chatJson.choices[0].message.annotations, [{
    type: "url_citation",
    url_citation: {
      url: "https://example.org/release",
      title: "Release Notes",
      start_index: expectedCiteStart,
      end_index: expectedCiteEnd,
    },
  }]);
  assert.equal(chatJson.choices[0].message.content.slice(expectedCiteStart, expectedCiteEnd), "updated API.");

  const respJsonRes = await callApi("responses", {
    model: "gemini-helium",
    thinking_level: 1,
    native_search: true,
    input: "Summarize release notes",
  });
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

  const chatSseRes = await callApi("chat", {
    model: "gemini-helium",
    thinking_level: 1,
    native_search: true,
    stream: true,
    messages: [{ role: "user", content: "Summarize release notes" }],
  });
  assert.equal(chatSseRes.status, 200);
  const chatSseText = await chatSseRes.text();
  assert.doesNotMatch(chatSseText, /\[span_0\]/);
  assert.doesNotMatch(chatSseText, /\[span_1\]/);
  assert.match(chatSseText, /`\[span_9\]\(start_span\)`/);
  assert.match(chatSseText, new RegExp(`"start_index":${expectedCiteStart},"end_index":${expectedCiteEnd}`));

  const respSseRes = await callApi("responses", {
    model: "gemini-helium",
    thinking_level: 1,
    native_search: true,
    stream: true,
    input: "Summarize release notes",
  });
  assert.equal(respSseRes.status, 200);
  const respSseText = await respSseRes.text();
  assert.doesNotMatch(respSseText, /\[span_0\]/);
  assert.doesNotMatch(respSseText, /\[span_1\]/);
  assert.match(respSseText, /response\.output_text\.annotation\.added/);
  assert.match(respSseText, new RegExp(`"start_index":${expectedCiteStart},"end_index":${expectedCiteEnd}`));

  // 2b. BOM-prefixed raw answer preserves exact byte offsets when mapping citations
  const bomRaw = "\ufeff[span_0](start_span)abcdef";
  const bomReport = {
    lastTextFrameIndex: 1,
    citations: [{ frameIndex: 1, link: "https://example.org/bom", startIndex: 23, endIndex: 26, title: "BOM Doc" }],
    webSources: [],
  };
  Object.defineProperty(bomReport, INTERNAL_RAW_ANSWER, { value: bomRaw, enumerable: false });
  const bomAnns = mapNativeSearchAnnotations("\ufeffabcdef", bomReport);
  assert.deepEqual(bomAnns, [
    { type: "url_citation", url: "https://example.org/bom", title: "BOM Doc", start_index: 1, end_index: 4 },
  ]);

  // 3. Structured Outputs (response_format: json_object) preserves literal [span_N] inside bare JSON strings
  const jsonText = '{"markdown":"[span_0](start_span)Release notes[span_0](end_span)"}';
  const structProvider = new NativeDirectProvider(
    { getValidAccessToken: async () => "tok" },
    {
      openTurn: () => ({
        cancel() {},
        events: (async function* () {
          yield {
            type: "frame",
            bytes: buildCustomFrame({
              text: jsonText,
              mode: 1,
              thinking: 1,
              attribution: "Used 4 Helium model",
              complete: true,
            }),
          };
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        })(),
      }),
    },
  );
  const structRes = await structProvider.runTurn(
    "acc-json",
    {
      model: "gemini-helium",
      thinking_level: 1,
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "Return JSON" }],
    },
    () => {},
  );
  assert.equal(structRes.content, jsonText);

  // 4. Direct NativeDirectProvider with incrementalOutput: true streaming cumulative frames split mid-marker
  const cumulativeSnapshots = [
    "[span_0](sta",
    "[span_0](start_span)Hello ",
    "[span_0](start_span)Hello world[span_0](en",
    "[span_0](start_span)Hello world[span_0](end_span) and `[span_1](start_span)`",
    "[span_0](start_span)Hello world[span_0](end_span) and `[span_1](start_span)` done.",
  ];
  const provider = new NativeDirectProvider(
    { getValidAccessToken: async () => "tok" },
    {
      openTurn: () => ({
        cancel() {},
        events: (async function* () {
          for (let i = 0; i < cumulativeSnapshots.length; i++) {
            yield {
              type: "frame",
              bytes: buildCustomFrame({
                text: cumulativeSnapshots[i],
                mode: 1,
                thinking: 1,
                attribution: "Used 4 Helium model",
                complete: i === cumulativeSnapshots.length - 1,
              }),
            };
          }
          yield { type: "end", httpStatus: 200, grpcStatus: 0 };
        })(),
      }),
    },
  );
  const deltas = [];
  const incResult = await provider.runTurn(
    "acc-inc",
    { model: "gemini-helium", thinking_level: 1, messages: [{ role: "user", content: "hi" }] },
    (delta) => { if (typeof delta?.content === "string" && delta.content) deltas.push(delta.content); },
    { incrementalOutput: true },
  );
  assert.equal(incResult.content, "Hello world and `[span_1](start_span)` done.");
  assert.equal(deltas.join(""), incResult.content);
  assert.ok(deltas.length >= 2, "expected incremental streaming deltas across frames");
});

test("Issue #41: native_search: 'auto' supports searched 200, cleanly unsearched 200 (with benign thought summaries), and fails closed on ambiguous Google traces or foreign tools across Chat & Responses JSON/SSE", async (t) => {
  // 1. Validation: accept true, false, 'auto', undefined; reject other values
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
    () => normalizeChatRequest({
      model: "gemini-neon",
      native_search: "auto",
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "hi" }],
    }),
    { code: "NATIVE_SEARCH_RESPONSE_FORMAT_CONFLICT" },
  );

  // 2. Cleanly unsearched 200 OK (including benign field-8 thought summary status) across Chat & Responses JSON + SSE
  const thoughtSummaryStatus = m(
    8,
    Buffer.concat([str(1, "Thinking through phrasing"), m(6, str(1, "Thinking through phrasing"))]),
  );
  const unsearchedEvents = [
    frame({ text: "Quick brown fox jumps over lazy dog.", tool: null, thinking: 1, clientExtra: [thoughtSummaryStatus] }),
    end,
  ];
  const unsearched = await setup(t, unsearchedEvents);
  for (const [apiKind, bodyPayload, stream] of [
    ["chat", { model: "gemini-neon", thinking_level: 1, native_search: "auto", stream: false, messages: [{ role: "user", content: "Rewrite." }] }, false],
    ["chat", { model: "gemini-neon", thinking_level: 1, native_search: "auto", stream: true, messages: [{ role: "user", content: "Rewrite." }] }, true],
    ["responses", { model: "gemini-neon", thinking_level: 1, native_search: "auto", stream: false, input: "Rewrite." }, false],
    ["responses", { model: "gemini-neon", thinking_level: 1, native_search: "auto", stream: true, input: "Rewrite." }, true],
  ]) {
    const res = await unsearched.request(apiKind, bodyPayload);
    assert.equal(res.status, 200, `${apiKind} stream=${stream}`);
    if (!stream) {
      const json = await res.json();
      assert.deepEqual(json.native_search, {
        provider: "gemini",
        mode: "auto",
        evidence: "google_final_invocation_not_reported",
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
      if (apiKind === "chat") {
        assert.equal(json.choices[0].message.annotations, undefined);
      } else {
        assert.deepEqual(json.output[0].content[0].annotations, []);
      }
    } else {
      const raw = await res.text();
      assert.match(raw, /"mode":"auto"/);
      assert.match(raw, /"googleToolReported":false/);
      assert.match(raw, /"sourceFormat":"answer_text; search_not_invoked"/);
    }
  }
  // Same unsearched upstream under strict native_search: true still fails closed with 502 NATIVE_SEARCH_NOT_OBSERVED
  const strictFail = await unsearched.request("chat", {
    model: "gemini-neon",
    thinking_level: 1,
    native_search: true,
    messages: [{ role: "user", content: "Rewrite." }],
  });
  assert.equal(strictFail.status, 502);
  assert.equal((await strictFail.json()).error.code, "NATIVE_SEARCH_NOT_OBSERVED");

  // 3. Searched 200 OK under native_search: 'auto' and native_search: true reports mode & citations
  const searchedEvents = [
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
  ];
  const searched = await setup(t, searchedEvents);
  for (const [val, expectedMode] of [["auto", "auto"], [true, "required"]]) {
    const res = await searched.request("chat", {
      model: "gemini-neon",
      thinking_level: 1,
      native_search: val,
      messages: [{ role: "user", content: "Search docs" }],
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.native_search.mode, expectedMode);
    assert.equal(json.native_search.googleToolReported, true);
    assert.equal(json.native_search.evidence, "upstream_final_tool_invocation");
    assert.equal(json.native_search.sourceFormat, "url_citation_annotations");
    assert.equal(json.choices[0].message.annotations.length, 1);
  }

  // 4. Ambiguous Google traces without finalToolInvocations MUST fail closed with 502 NATIVE_SEARCH_NOT_OBSERVED under 'auto'
  const googleRunningStatus = m(6, m(2, Buffer.concat([str(1, "google"), v(3, 1)])));
  for (const [label, events] of [
    ["google status without final report", [frame({ text: "Maybe searched", tool: null, thinking: 1, clientExtra: [googleRunningStatus] }), end]],
    ["citation without final report", [frame({ text: "See docs", tool: null, thinking: 1, modelExtra: [citationMsg({ url: "https://example.org/a", start: 0, end: 8 })] }), end]],
    ["webSource without final report", [frame({ text: "See docs", tool: null, thinking: 1, modelExtra: [webSourceMsg({ url: "https://example.org/a" })] }), end]],
    ["filtered IP-literal raw source without final report", [frame({ text: "See docs", tool: null, thinking: 1, modelExtra: [webSourceMsg({ url: "http://93.184.216.34/doc" })] }), end]],
    ["excludedUrl (forceAccount) without final report", [frame({ text: "See docs", tool: null, thinking: 1, modelExtra: [webSourceMsg({ url: "https://mail.google.com/a", forceAccount: true })] }), end]],
  ]) {
    const amb = await setup(t, events);
    const res = await amb.request("chat", {
      model: "gemini-neon",
      thinking_level: 1,
      native_search: "auto",
      messages: [{ role: "user", content: label }],
    });
    assert.equal(res.status, 502, `${label} must fail closed`);
    assert.equal((await res.json()).error.code, "NATIVE_SEARCH_NOT_OBSERVED");
  }

  // 5. Foreign native tool under native_search: 'auto' still fails closed with 502 UNSUPPORTED_NATIVE_TOOL_REPORT
  const foreign = await setup(t, [frame({ text: "Checked Gmail", tool: "gmail", thinking: 1 }), end]);
  const foreignRes = await foreign.request("chat", {
    model: "gemini-neon",
    thinking_level: 1,
    native_search: "auto",
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(foreignRes.status, 502);
  assert.equal((await foreignRes.json()).error.code, "UNSUPPORTED_NATIVE_TOOL_REPORT");
});

test("Issue #42: GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES is strictly validated, raises native_search cap cleanly, preserves 16 KiB default & native_youtube cap, and respects GEMINI_PROMPT_MAX_CHARS", async (t) => {
  // 1. Parser bounds & fail-fast validation
  assert.equal(DEFAULT_NATIVE_SEARCH_PROMPT_MAX_BYTES, 16 * 1024);
  assert.equal(NATIVE_YOUTUBE_PROMPT_MAX_BYTES, 16 * 1024);
  assert.equal(resolveNativeSearchMaxPromptBytes(undefined), 16 * 1024);
  assert.equal(resolveNativeSearchMaxPromptBytes(""), 16 * 1024);
  assert.equal(resolveNativeSearchMaxPromptBytes("16384"), 16384);
  assert.equal(resolveNativeSearchMaxPromptBytes(String(PROMPT_MAX_BYTES)), PROMPT_MAX_BYTES);
  for (const bad of ["0", "-1", "16383", String(PROMPT_MAX_BYTES + 1), "abc", "16384.5", "16384px", 16383, {}]) {
    assert.throws(
      () => resolveNativeSearchMaxPromptBytes(bad),
      (err) => err.code === "INVALID_NATIVE_SEARCH_MAX_PROMPT_BYTES",
    );
  }

  // 2. Exact ±1 byte boundary on default 16 KiB and multibyte CJK prompt raised via custom limit (32 KiB)
  const baseBody = { model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: "a" }] };
  const baseBytes = Buffer.byteLength(buildCanonicalPrompt(normalizeChatRequest(baseBody)).messages[0].content, "utf8");
  const exactBudgetDelta = 16 * 1024 - baseBytes;
  assert.doesNotThrow(() => normalizeChatRequest({
    model: "gemini-neon",
    thinking_level: 1,
    native_search: true,
    messages: [{ role: "user", content: "a".repeat(1 + exactBudgetDelta) }],
  }));
  assert.throws(
    () => normalizeChatRequest({
      model: "gemini-neon",
      thinking_level: 1,
      native_search: true,
      messages: [{ role: "user", content: "a".repeat(2 + exactBudgetDelta) }],
    }),
    (err) => err.code === "NATIVE_SEARCH_PROMPT_TOO_LARGE" && err.status === 413,
  );

  // Multibyte CJK (~18 KiB = 6,000 Korean chars) fails at default 16 KiB, passes at 32 KiB, fails at 32 KiB+
  const cjk18KiB = "가".repeat(6000);
  assert.throws(
    () => normalizeChatRequest({ model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: cjk18KiB }] }),
    { code: "NATIVE_SEARCH_PROMPT_TOO_LARGE" },
  );
  assert.doesNotThrow(() => normalizeChatRequest(
    { model: "gemini-neon", thinking_level: 1, native_search: "auto", messages: [{ role: "user", content: cjk18KiB }] },
    { nativeSearchMaxPromptBytes: 32 * 1024 },
  ));
  assert.throws(
    () => normalizeChatRequest(
      { model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: "가".repeat(11500) }] },
      { nativeSearchMaxPromptBytes: 32 * 1024 },
    ),
    (err) => err.code === "NATIVE_SEARCH_PROMPT_TOO_LARGE" && err.status === 413,
  );

  // 3. native_youtube stays fixed at 16 KiB even when nativeSearchMaxPromptBytes is raised
  assert.throws(
    () => normalizeChatRequest(
      {
        model: "gemini-helium",
        thinking_level: 1,
        native_youtube: true,
        messages: [{ role: "user", content: `https://youtu.be/dQw4w9WgXcQ ${cjk18KiB}` }],
      },
      { nativeSearchMaxPromptBytes: 64 * 1024 },
    ),
    (err) => err.code === "NATIVE_YOUTUBE_PROMPT_TOO_LARGE" && err.status === 413,
  );

  // 4. Direct runNativeSearchDiagnostic stays bounded at 16 KiB by default and rejects >16 KiB on youtube_tool
  const diagOverDefault = await runNativeSearchDiagnostic({
    getAccessToken: async () => "tok",
    openTurn: () => { throw new Error("must not connect"); },
    query: cjk18KiB,
    model: "gemini-neon",
    thinkingLevel: 1,
  });
  assert.equal(diagOverDefault.ok, false);
  assert.equal(diagOverDefault.errorCode, "INVALID_DIAGNOSTIC_INPUT");
  const diagYoutubeRaised = await runNativeSearchDiagnostic({
    getAccessToken: async () => "tok",
    openTurn: () => { throw new Error("must not connect"); },
    query: "https://youtu.be/dQw4w9WgXcQ",
    model: "gemini-helium",
    thinkingLevel: 1,
    toolMode: "youtube_tool",
    maxPromptBytes: 32 * 1024,
  });
  assert.equal(diagYoutubeRaised.ok, false);
  assert.equal(diagYoutubeRaised.errorCode, "INVALID_DIAGNOSTIC_INPUT");

  // 5. End-to-end Gateway HTTP with raised nativeSearchMaxPromptBytes succeeds for 18 KiB CJK prompt
  //    on Chat, Responses, and remote https:// user images (post-download prompt rebuild preserves cap)
  const tinyPngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
  const directory = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()), "native-search-cap-"));
  const store = new StateStore({ directory, adminPassword: "synthetic-search-cap-password" });
  store.data.profile = { clientId: "synthetic-client", clientSecret: "synthetic-secret", scopes: [] };
  store.data.accounts = [{ id: "acc-cap", enabled: true, status: "ready", refreshToken: "synthetic-refresh" }];
  store.data.settings = { ...store.settings(), allowRemoteImages: true };
  const accounts = new Accounts(store, { refresh: async () => ({ accessToken: "tok-cap", expiresInSeconds: 3600 }) });
  const key = store.createKey("cap-key").key;
  const app = createGateway({
    store,
    accounts,
    nativeSearchMaxPromptBytes: 32 * 1024,
    downloadImages: async (items) => items.map(() => ({ kind: "image", mimeType: "image/png", data: tinyPngBytes, width: 1, height: 1 })),
    uploadImages: async (_tok, items) => items.map(({ mimeType }, i) => ({ mimeType, blobId: `blob-${i}` })),
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        yield frame({ text: "CJK search ok", tool: "google", thinking: 1 });
        yield end;
      })(),
    }),
  });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(async () => { await app.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  for (const [endpoint, body] of [
    ["/v1/chat/completions", { model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: cjk18KiB }] }],
    ["/v1/responses", { model: "gemini-neon", thinking_level: 1, native_search: "auto", input: cjk18KiB }],
    [
      "/v1/chat/completions",
      {
        model: "gemini-neon",
        thinking_level: 1,
        native_search: true,
        messages: [{
          role: "user",
          content: [
            { type: "text", text: cjk18KiB },
            { type: "image_url", image_url: { url: "https://example.org/pic.png" } },
          ],
        }],
      },
    ],
  ]) {
    const res = await fetch(`${origin}${endpoint}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, `${endpoint} with 18 KiB CJK prompt should succeed under 32 KiB cap`);
  }

  // 6. P1-1 regression: non-search turns with raised nativeSearchMaxPromptBytes preserve CANONICAL_BUILT
  //    cache match (never force re-normalization or drop maxImages).
  const nonSearchNormalized = normalizeChatRequest(
    { model: "gemini-neon", messages: [{ role: "user", content: "ordinary turn" }] },
    { nativeSearchMaxPromptBytes: 32 * 1024 },
  );
  const nonSearchProvider = new NativeDirectProvider(
    { getValidAccessToken: async () => "tok" },
    {
      openTurn: () => ({
        cancel() {},
        events: (async function* () {
          yield frame({ text: "ordinary ok", tool: null, thinking: 2 });
          yield end;
        })(),
      }),
    },
  );
  const nonSearchOut = await nonSearchProvider.runTurn("acc-1", nonSearchNormalized, () => {}, {
    preNormalized: true,
    nativeSearchMaxPromptBytes: 32 * 1024,
  });
  assert.equal(nonSearchOut.content, "ordinary ok");

  // 7. Subprocess check: gateway-server.mjs fails fast with structured JSON error when
  //    GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES is invalid in .env (GATEWAY_ENV_FILE),
  //    and smaller GEMINI_PROMPT_MAX_CHARS triggers PROMPT_TOO_LARGE before larger byte cap.
  const envDir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()), "native-search-env-"));
  t.after(() => fs.rmSync(envDir, { recursive: true, force: true }));
  const badEnvFile = path.join(envDir, ".env");
  fs.writeFileSync(badEnvFile, "GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES=1024\n", { mode: 0o600 });
  let startStderr = "";
  let startStatus = 0;
  try {
    execFileSync(process.execPath, ["src/gateway-server.mjs"], {
      env: { ...process.env, GATEWAY_ENV_FILE: badEnvFile, GATEWAY_DATA_DIR: envDir },
      encoding: "utf8",
      stdio: "pipe",
    });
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
    [
      "--input-type=module",
      "-e",
      `import { normalizeChatRequest } from "./src/openai-contract.mjs";
       try {
         normalizeChatRequest({ model: "gemini-neon", thinking_level: 1, native_search: true, messages: [{ role: "user", content: "a".repeat(25000) }] });
         console.log("UNEXPECTED_OK");
       } catch (e) {
         console.log(e.code);
       }`,
    ],
    {
      env: { ...process.env, GATEWAY_NATIVE_SEARCH_MAX_PROMPT_BYTES: "65536", GEMINI_PROMPT_MAX_CHARS: "20000" },
      encoding: "utf8",
    },
  );
  assert.equal(precedenceOut.trim(), "PROMPT_TOO_LARGE");
});
