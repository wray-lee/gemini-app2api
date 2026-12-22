import test from "node:test";
import assert from "node:assert/strict";
import { runNativeSearchDiagnostic, INTERNAL_ATTRIBUTION } from "../src/gateway/native-search-diagnostic.mjs";
import { buildConsumerToolInitial } from "../native-wire/consumer-tool-codec.mjs";
import {
  parse,
  lengthDelimited as m,
  varintField as v,
} from "../native-wire/protobuf.mjs";

const fixed = {
  userText: "q",
  clientMetadata: {
    clientType: 21,
    languageCode: "en",
    interfaceLanguageCode: "en",
    clientVersion: "fixture",
    clientInstanceId: "fixed",
    triggerType: 1,
    uiSource: 1,
  },
};
const textFrame = (text = "Synthetic answer", mode = 3, thinking = 2, attribution = undefined) => {
  const attrText =
    attribution !== undefined
      ? attribution
      : mode === 3
        ? "Used 4 Neon High model"
        : mode === 1
          ? "Used 4 Hydrogen model"
          : null;
  return m(
    1003,
    m(
      1,
      Buffer.concat([
        m(
          1,
          Buffer.concat([
            m(1, Buffer.from("synthetic-response")),
            m(2, m(1, Buffer.from(text))),
          ]),
        ),
        ...(attrText ? [m(30, Buffer.from(attrText))] : []),
        v(9, 1),
        v(11, 0),
        v(31, 0),
        v(41, mode),
        ...(thinking === null ? [] : [v(42, thinking)]),
      ]),
    ),
  );
};
const synthetic = (events) => ({
  cancel() {},
  events: (async function* () {
    yield* events;
  })(),
});
const run = (options = {}) =>
  runNativeSearchDiagnostic({
    getAccessToken: async () => "fixture-token",
    query: "public query",
    openTurn: () =>
      synthetic([
        { type: "frame", bytes: textFrame() },
        { type: "end", httpStatus: 200, grpcStatus: 0 },
      ]),
    ...options,
  });

test("native permission changes only field 15 with fixed inputs; defaults and invalid combinations", () => {
  const baseline = buildConsumerToolInitial(fixed);
  const enabled = buildConsumerToolInitial({
    ...fixed,
    allowNativeTools: true,
  });
  const template = (bytes) =>
    parse(
      parse(parse(bytes).find((f) => f.number === 1000).payload).find(
        (f) => f.number === 1001,
      ).payload,
    ).find((f) => f.number === 1).payload;
  const fields = (bytes) =>
    parse(bytes).map((f) => [f.number, f.wire, [...f.raw]]);
  assert.deepEqual(
    fields(template(baseline)).filter((f) => f[0] !== 15),
    fields(template(enabled)).filter((f) => f[0] !== 15),
  );
  assert.equal(
    parse(template(baseline)).find((f) => f.number === 15).payload[0],
    1,
  );
  assert.equal(
    parse(template(enabled)).find((f) => f.number === 15).payload[0],
    0,
  );
  assert.throws(
    () => buildConsumerToolInitial({ userText: "q", allowNativeTools: 1 }),
    { code: "INVALID_NATIVE_TOOLS_PERMISSION" },
  );
  assert.throws(
    () =>
      buildConsumerToolInitial({
        userText: "q",
        allowNativeTools: true,
        tools: [{ type: "function", function: { name: "f" } }],
      }),
    { code: "NATIVE_TOOLS_WITH_DECLARATIONS" },
  );
});

test("uses provider validation and forwards only diagnostic query plus explicit permission", async () => {
  let observed;
  const report = await run({
    allowNativeTools: true,
    openTurn(token, options) {
      observed = { token, options };
      return synthetic([
        { type: "frame", bytes: textFrame() },
        { type: "end", httpStatus: 200, grpcStatus: 0 },
      ]);
    },
  });
  assert.equal(observed.options.messages[0].content, "public query");
  assert.equal(observed.options.allowNativeTools, true);
  assert.equal(observed.options.modeCategory, 3);
  assert.equal(observed.options.thinkingLevel, 2);
  assert.equal(observed.options.temporaryChat, true);
  assert.equal(report.ok, true);
  assert.equal(report.nativeToolsRequested, true);
  assert.equal(report.searchExecuted, null);
});

test("permission defaults false and diagnostic query has no tool-prohibition instruction", async () => {
  let observed;
  const report = await run({
    openTurn(_token, options) {
      observed = options;
      return synthetic([
        { type: "frame", bytes: textFrame() },
        { type: "end", httpStatus: 200, grpcStatus: 0 },
      ]);
    },
  });
  assert.equal(observed.allowNativeTools, false);
  assert.deepEqual(observed.messages, [
    { role: "user", content: "public query" },
  ]);
  assert.equal(report.nativeToolsRequested, false);
});

test("input validation and pre-abort happen before authentication", async () => {
  let authCalls = 0;
  const getAccessToken = async () => {
    authCalls++;
    return "fixture";
  };
  const controller = new AbortController();
  controller.abort();
  const base = { getAccessToken, openTurn: () => synthetic([]), query: "q" };
  assert.equal(
    (await runNativeSearchDiagnostic({ ...base, signal: controller.signal }))
      .errorCode,
    "NATIVE_TURN_ABORTED",
  );
  assert.equal(
    (await runNativeSearchDiagnostic({ ...base, timeoutMs: 180001 })).errorCode,
    "INVALID_DIAGNOSTIC_INPUT",
  );
  assert.equal(authCalls, 0);
});

test("auth and read deadlines preserve safe provider codes and withhold metadata", async () => {
  const auth = await runNativeSearchDiagnostic({
    getAccessToken: () => new Promise(() => {}),
    openTurn: () => {
      throw Error("must not open");
    },
    query: "q",
    timeoutMs: 10,
  });
  assert.equal(auth.errorCode, "NATIVE_TURN_TIMEOUT");
  const waiting = await runNativeSearchDiagnostic({
    getAccessToken: async () => "fixture",
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        await new Promise(() => {});
      })(),
    }),
    query: "q",
    timeoutMs: 10,
  });
  assert.equal(waiting.errorCode, "NATIVE_TURN_TIMEOUT");
  assert.deepEqual(waiting.citations, []);
});

test("provider stops reject missing completion, downgrade, wrong thinking and native operations", async () => {
  for (const [events, code] of [
    [
      [{ type: "end", httpStatus: 200, grpcStatus: 0 }],
      "INCOMPLETE_NATIVE_RESPONSE",
    ],
    [
      [
        { type: "frame", bytes: textFrame("answer", 9, 2) },
        { type: "end", httpStatus: 200, grpcStatus: 0 },
      ],
      "MODEL_DOWNGRADE_REJECTED",
    ],
    [
      [
        { type: "frame", bytes: textFrame("answer", 3, 1) },
        { type: "end", httpStatus: 200, grpcStatus: 0 },
      ],
      "NATIVE_THINKING_MISMATCH",
    ],
    [
      [
        {
          type: "frame",
          bytes: m(
            1003,
            m(1, Buffer.concat([v(9, 1), v(41, 3), m(7, Buffer.alloc(0))])),
          ),
        },
        { type: "end", httpStatus: 200, grpcStatus: 0 },
      ],
      "UNSUPPORTED_NATIVE_TOOL_EVENT",
    ],
  ]) {
    const report = await run({ openTurn: () => synthetic(events) });
    assert.equal(report.ok, false);
    assert.equal(report.errorCode, code);
    assert.deepEqual(report.webSources, []);
  }
});

test("duplicate wrapper fields and oversized response fail closed", async () => {
  const duplicate = Buffer.concat([textFrame(), m(1003, Buffer.alloc(0))]);
  const bad = await run({
    openTurn: () =>
      synthetic([
        { type: "frame", bytes: duplicate },
        { type: "end", httpStatus: 200, grpcStatus: 0 },
      ]),
  });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.citations, []);
  const large = await run({
    openTurn: () =>
      synthetic([{ type: "frame", bytes: Buffer.alloc(1024 * 1024 + 1) }]),
  });
  assert.equal(large.errorCode, "NATIVE_RESPONSE_LIMIT");
});

test("transport status codes are preserved and failure never releases metadata", async () => {
  const report = await run({
    openTurn: () =>
      synthetic([
        { type: "frame", bytes: textFrame() },
        { type: "end", httpStatus: 429, grpcStatus: 8 },
      ]),
  });
  assert.equal(report.errorCode, "NATIVE_RATE_LIMITED");
  assert.equal(report.stopRound, true);
  assert.deepEqual(report.citations, []);
});
test("validated metadata is retained only after provider completion; reset withholds it", async () => {
  const citation = m(6, m(3, Buffer.from("https://example.org/source")));
  const inner = Buffer.concat([
    m(1, Buffer.from("synthetic-response")),
    m(2, m(1, Buffer.from("Synthetic answer"))),
    citation,
  ]);
  const frame = m(
    1003,
    m(
      1,
      Buffer.concat([
        m(1, inner),
        m(30, Buffer.from("Used 4 Neon High model")),
        v(9, 1),
        v(11, 0),
        v(31, 0),
        v(41, 3),
        v(42, 2),
      ]),
    ),
  );
  const valid = await run({
    openTurn: () =>
      synthetic([
        { type: "frame", bytes: frame },
        { type: "end", httpStatus: 200, grpcStatus: 0 },
      ]),
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.lastTextFrameIndex, 1);
  assert.equal(valid.citationCount, 1);
  assert.equal(valid.citations[0].frameIndex, 1);

  const draftInner = Buffer.concat([
    m(1, Buffer.from("synthetic-response")),
    m(2, m(1, Buffer.from("draft text"))),
    citation,
  ]);
  const draftFrame = m(
    1003,
    m(
      1,
      Buffer.concat([
        m(1, draftInner),
        m(30, Buffer.from("Used 4 Neon High model")),
        v(9, 0),
        v(11, 0),
        v(31, 0),
        v(41, 3),
        v(42, 2),
      ]),
    ),
  );
  const trailingMetaOnly = m(
    1003,
    m(
      1,
      Buffer.concat([
        m(1, Buffer.concat([m(1, Buffer.from("synthetic-response")), citation])),
        m(30, Buffer.from("Used 4 Neon High model")),
        v(9, 1),
        v(11, 0),
        v(31, 0),
        v(41, 3),
        v(42, 2),
      ]),
    ),
  );
  const multiFrame = await run({
    openTurn: () =>
      synthetic([
        { type: "frame", bytes: draftFrame },
        { type: "frame", bytes: textFrame("Final text") },
        { type: "frame", bytes: trailingMetaOnly },
        { type: "end", httpStatus: 200, grpcStatus: 0 },
      ]),
  });
  assert.equal(multiFrame.ok, true);
  assert.equal(multiFrame.answer, "Final text");
  assert.equal(multiFrame.lastTextFrameIndex, 2);
  assert.deepEqual(multiFrame.framesWithMetadata, [1, 3]);
  async function* resetAfterComplete() {
    yield { type: "frame", bytes: frame };
    throw Object.assign(new Error(), { code: "NATIVE_STREAM_RESET" });
  }
  const reset = await run({
    openTurn: () => ({ cancel() {}, events: resetAfterComplete() }),
  });
  assert.equal(reset.errorCode, "NATIVE_STREAM_RESET");
  assert.deepEqual(reset.citations, []);
});
test("caller abort and aggregate metadata limits withhold diagnostic results", async () => {
  const controller = new AbortController();
  const pending = run({
    signal: controller.signal,
    openTurn: () => ({
      cancel() {},
      events: (async function* () {
        await new Promise(() => {});
      })(),
    }),
  });
  controller.abort();
  const aborted = await pending;
  assert.equal(aborted.errorCode, "NATIVE_TURN_ABORTED");
  const citation = m(6, m(3, Buffer.from("https://example.org/source")));
  const frame = m(
    1003,
    m(
      1,
      Buffer.concat([
        m(
          1,
          Buffer.concat([
            m(1, Buffer.from("synthetic-response")),
            m(2, m(1, Buffer.from("Synthetic answer"))),
            ...Array(64).fill(citation),
          ]),
        ),
        m(30, Buffer.from("Used 4 Neon High model")),
        v(9, 1),
        v(11, 0),
        v(31, 0),
        v(41, 3),
        v(42, 2),
      ]),
    ),
  );
  const events = [
    ...Array(5).fill({ type: "frame", bytes: frame }),
    { type: "end", httpStatus: 200, grpcStatus: 0 },
  ];
  const limited = await run({ openTurn: () => synthetic(events) });
  assert.equal(limited.errorCode, "NATIVE_METADATA_LIMIT");
  assert.deepEqual(limited.citations, []);
});

test("precondition and credential failures stop the diagnostic round", async () => {
  const rejected = await run({
    openTurn: () =>
      synthetic([{ type: "end", httpStatus: 200, grpcStatus: 9 }]),
  });
  assert.equal(rejected.errorCode, "NATIVE_PRECONDITION_REQUIRED");
  assert.equal(rejected.stopRound, true);
  for (const code of ["ACCOUNT_LOGIN_REQUIRED", "OAUTH_REFRESH_FAILED"]) {
    let opened = false;
    const report = await run({
      getAccessToken: async () => {
        throw Object.assign(new Error("private"), { code });
      },
      openTurn: () => {
        opened = true;
        return synthetic([]);
      },
    });
    assert.equal(report.errorCode, code);
    assert.equal(report.stopRound, true);
    assert.equal(opened, false);
    assert.deepEqual(report.citations, []);
  }
});

test("native-search diagnostic supports gemini-helium across thinking levels 0/1/2/4, scoped 0->1 promotion, and rejects mismatches/invalid inputs", async () => {
  for (const [reqLevel, obsLevel] of [[2, 2], [4, 4], [1, 1], [0, 0], [0, 1]]) {
    const report = await runNativeSearchDiagnostic({
      getAccessToken: async () => "token",
      openTurn: (_token, options) => {
        assert.equal(options.modeCategory, 1);
        assert.equal(options.thinkingLevel, reqLevel);
        return synthetic([
          { type: "frame", bytes: textFrame(`hydrogen level ${reqLevel}->${obsLevel}`, 1, obsLevel) },
          { type: "end", httpStatus: 200, grpcStatus: 0 },
        ]);
      },
      query: "Synthetic hydrogen search",
      model: "gemini-helium",
      thinkingLevel: reqLevel,
      allowNativeTools: true,
    });
    assert.equal(report.ok, true, `${reqLevel}->${obsLevel}`);
    assert.equal(report.requestedModel, "gemini-helium");
    assert.equal(report.resolvedModeCategory, 1);
    assert.equal(report.requestedThinkingLevel, reqLevel);
    assert.equal(report.thinkingLevel, obsLevel);
    assert.equal(report[INTERNAL_ATTRIBUTION], "Used 4 Hydrogen model");
    assert.doesNotMatch(JSON.stringify(report), /Used 4 Hydrogen model|"attribution"/);
  }

  // Non-search baseline diagnostic (allowNativeTools: false) keeps strict thinking equality.
  const controlMismatch = await runNativeSearchDiagnostic({
    getAccessToken: async () => "token",
    openTurn: () => synthetic([
      { type: "frame", bytes: textFrame("baseline promoted", 1, 1) },
      { type: "end", httpStatus: 200, grpcStatus: 0 },
    ]),
    query: "Synthetic hydrogen control",
    model: "gemini-helium",
    thinkingLevel: 0,
    allowNativeTools: false,
  });
  assert.equal(controlMismatch.ok, false);
  assert.equal(controlMismatch.errorCode, "NATIVE_THINKING_MISMATCH");

  // Unexpected thinking levels (including absent field 42) fail closed.
  for (const [reqLevel, obsLevel] of [[0, 2], [0, null], [1, 0], [1, 2], [2, 1]]) {
    const mismatch = await runNativeSearchDiagnostic({
      getAccessToken: async () => "token",
      openTurn: () => synthetic([
        { type: "frame", bytes: textFrame("wrong level", 1, obsLevel) },
        { type: "end", httpStatus: 200, grpcStatus: 0 },
      ]),
      query: "Synthetic hydrogen mismatch",
      model: "gemini-helium",
      thinkingLevel: reqLevel,
      allowNativeTools: true,
    });
    assert.equal(mismatch.ok, false, `mismatch ${reqLevel}->${obsLevel}`);
    assert.equal(mismatch.errorCode, "NATIVE_THINKING_MISMATCH");
  }

  // Wrong or missing Helium attribution fails closed with MODEL_DOWNGRADE_REJECTED.
  for (const badAttr of ["Used 4 Neon High model", "Used 3.5 Flash model", null]) {
    const downgraded = await runNativeSearchDiagnostic({
      getAccessToken: async () => "token",
      openTurn: () => synthetic([
        { type: "frame", bytes: textFrame("wrong attr", 1, 2, badAttr) },
        { type: "end", httpStatus: 200, grpcStatus: 0 },
      ]),
      query: "Synthetic hydrogen attribution check",
      model: "gemini-helium",
      thinkingLevel: 2,
      allowNativeTools: true,
    });
    assert.equal(downgraded.ok, false);
    assert.equal(downgraded.errorCode, "MODEL_DOWNGRADE_REJECTED");
  }

  // Neon Google Search supports thinking levels 0, 1, and 2 (including 0->1 promotion),
  // while keeping non-search baseline diagnostic exact and rejecting unexpected promotions.
  for (const [reqLevel, obsLevel, attr] of [
    [0, 0, "Used 4 Neon model"],
    [0, 1, "Used 4 Neon model"],
    [1, 1, "Used 4 Neon model"],
    [2, 2, "Used 4 Neon High model"],
  ]) {
    const neonReport = await runNativeSearchDiagnostic({
      getAccessToken: async () => "token",
      openTurn: (_token, opts) => {
        assert.equal(opts.modeCategory, 3);
        assert.equal(opts.thinkingLevel, reqLevel);
        return synthetic([
          { type: "frame", bytes: textFrame(`neon level ${reqLevel}->${obsLevel}`, 3, obsLevel, attr) },
          { type: "end", httpStatus: 200, grpcStatus: 0 },
        ]);
      },
      query: "Synthetic neon search",
      model: "gemini-neon",
      thinkingLevel: reqLevel,
      allowNativeTools: true,
    });
    assert.equal(neonReport.ok, true, `neon ${reqLevel}->${obsLevel}`);
    assert.equal(neonReport.requestedModel, "gemini-neon");
    assert.equal(neonReport.resolvedModeCategory, 3);
    assert.equal(neonReport.requestedThinkingLevel, reqLevel);
    assert.equal(neonReport.thinkingLevel, obsLevel);
    assert.equal(neonReport[INTERNAL_ATTRIBUTION], attr);
  }
  const neonControlMismatch = await runNativeSearchDiagnostic({
    getAccessToken: async () => "token",
    openTurn: () => synthetic([
      { type: "frame", bytes: textFrame("baseline promoted", 3, 1, "Used 4 Neon model") },
      { type: "end", httpStatus: 200, grpcStatus: 0 },
    ]),
    query: "Synthetic neon control",
    model: "gemini-neon",
    thinkingLevel: 0,
    allowNativeTools: false,
  });
  assert.equal(neonControlMismatch.ok, false);
  assert.equal(neonControlMismatch.errorCode, "NATIVE_THINKING_MISMATCH");

  for (const [reqLevel, obsLevel] of [[0, 2], [0, null], [1, 0], [1, 2], [2, 1]]) {
    const mismatch = await runNativeSearchDiagnostic({
      getAccessToken: async () => "token",
      openTurn: () => synthetic([
        { type: "frame", bytes: textFrame("wrong neon level", 3, obsLevel, "Used 4 Neon model") },
        { type: "end", httpStatus: 200, grpcStatus: 0 },
      ]),
      query: "Synthetic neon mismatch",
      model: "gemini-neon",
      thinkingLevel: reqLevel,
      allowNativeTools: true,
    });
    assert.equal(mismatch.ok, false, `neon mismatch ${reqLevel}->${obsLevel}`);
    assert.equal(mismatch.errorCode, "NATIVE_THINKING_MISMATCH");
  }

  // Unsupported model/level pairs and prototype keys are rejected before transport.
  for (const [toolMode, badModel, badLevel] of [
    ["google", "gemini-flash", 2],
    ["google", "gemini-carbon", 2],
    ["google", "gemini-helium", 3],
    ["google", "gemini-neon", 5],
    ["youtube_tool", "gemini-flash-lite", 2],
    ["youtube_tool", "gemini-neon", 0],
    ["youtube_tool", "gemini-neon", 1],
    ["youtube_tool", "gemini-neon", 4],
    ["google", "__proto__", 2],
    ["google", "constructor", 2],
  ]) {
    let opened = false;
    const invalid = await runNativeSearchDiagnostic({
      getAccessToken: async () => "token",
      openTurn: () => { opened = true; return synthetic([]); },
      query: "Synthetic unsupported model",
      model: badModel,
      thinkingLevel: badLevel,
      toolMode,
      allowNativeTools: true,
    });
    assert.equal(invalid.ok, false, `${toolMode}:${badModel}:${badLevel}`);
    assert.equal(invalid.errorCode, "INVALID_DIAGNOSTIC_INPUT");
    assert.equal(opened, false);
  }

  // Diagnostic preserves provider errorStatus and stopRound for quota/refusal, and omits errorStatus on wrapper failures.
  const quotaBytes = m(1003, m(1, Buffer.concat([
    m(1, Buffer.concat([m(1, Buffer.from("r1")), m(2, m(1, Buffer.from("q")))])),
    m(30, Buffer.from("Used 4 Hydrogen model")),
    v(9, 1), v(11, 0), v(31, 8), v(41, 1), v(42, 2),
  ])));
  const quotaReport = await runNativeSearchDiagnostic({
    getAccessToken: async () => "token",
    openTurn: () => synthetic([{ type: "frame", bytes: quotaBytes }, { type: "end", httpStatus: 200, grpcStatus: 0 }]),
    query: "Synthetic quota check",
    model: "gemini-helium",
    thinkingLevel: 2,
    allowNativeTools: true,
  });
  assert.equal(quotaReport.ok, false);
  assert.equal(quotaReport.errorCode, "NATIVE_QUOTA_INSUFFICIENT");
  assert.equal(quotaReport.errorStatus, 429);
  assert.equal(quotaReport.stopRound, true);

  const badWrapperBytes = m(1003, Buffer.concat([m(1, Buffer.alloc(0)), m(1, Buffer.alloc(0))]));
  const wrapperReport = await runNativeSearchDiagnostic({
    getAccessToken: async () => "token",
    openTurn: () => synthetic([{ type: "frame", bytes: badWrapperBytes }, { type: "end", httpStatus: 200, grpcStatus: 0 }]),
    query: "Synthetic wrapper failure check",
    model: "gemini-helium",
    thinkingLevel: 2,
    allowNativeTools: true,
  });
  assert.equal(wrapperReport.ok, false);
  assert.equal(wrapperReport.errorCode, "INVALID_NATIVE_RESPONSE");
  assert.equal(wrapperReport.errorStatus, undefined);
});

test("Issue #30: google mode ignores exact field-8 thought-summary status while staying fail-closed on malformed/foreign/youtube entries", async () => {
  const thoughtSummaryStatus = (summaryText) => {
    const buf = Buffer.from(summaryText, "utf8");
    return m(8, Buffer.concat([m(1, buf), m(6, m(1, buf))]));
  };
  const googleFinalStatus = m(8, m(2, Buffer.concat([m(1, Buffer.from("google")), v(3, 2)])));
  const buildNeonFrame = ({ thinking = 1, extraStatuses = [] } = {}) =>
    m(
      1003,
      m(
        1,
        Buffer.concat([
          m(1, Buffer.concat([m(1, Buffer.from("r-neon")), m(2, m(1, Buffer.from("Direct Neon answer")))])),
          ...extraStatuses,
          m(30, Buffer.from("Used 4 Neon model")),
          v(9, 1),
          v(11, 0),
          v(31, 0),
          v(41, 3),
          v(42, thinking),
        ]),
      ),
    );

  // 1. Benign field-8 thought-summary alone at thinking_level 1 & 2 (including exact 16,384-byte boundary)
  const exactMaxSummary = "a".repeat(16384);
  for (const [thinking, summary] of [[1, "Thinking through the prompt"], [2, exactMaxSummary]]) {
    const report = await runNativeSearchDiagnostic({
      getAccessToken: async () => "token",
      openTurn: () => synthetic([
        { type: "frame", bytes: buildNeonFrame({ thinking, extraStatuses: [thoughtSummaryStatus(summary)] }) },
        { type: "end", httpStatus: 200, grpcStatus: 0 },
      ]),
      query: "Rewrite concisely",
      model: "gemini-neon",
      thinkingLevel: thinking,
      allowNativeTools: true,
    });
    assert.equal(report.ok, true);
    assert.equal(report.otherToolStatusCount, 0);
    assert.equal(report.googleToolReported, false);
  }

  // 2. Benign field-8 paired with valid google field-8 invocation yields googleToolReported=true, otherToolStatusCount=0
  const mixed = await runNativeSearchDiagnostic({
    getAccessToken: async () => "token",
    openTurn: () => synthetic([
      { type: "frame", bytes: buildNeonFrame({ thinking: 1, extraStatuses: [thoughtSummaryStatus("Checking sources"), googleFinalStatus] }) },
      { type: "end", httpStatus: 200, grpcStatus: 0 },
    ]),
    query: "Check latest docs",
    model: "gemini-neon",
    thinkingLevel: 1,
    allowNativeTools: true,
  });
  assert.equal(mixed.ok, true);
  assert.equal(mixed.googleToolReported, true);
  assert.equal(mixed.otherToolStatusCount, 0);

  // 3. Fail-closed on non-exact field-8 shapes & invalid text (bare field 1, mismatched 6.1, extra field, empty, whitespace, NUL, BOM, format-only, >16 KiB, invalid UTF-8, BOM toolId)
  const badStatuses = [
    m(8, m(1, Buffer.from("Bare label only"))),
    m(8, Buffer.concat([m(1, Buffer.from("Label A")), m(6, m(1, Buffer.from("Label B")))])),
    m(8, Buffer.concat([m(1, Buffer.from("Label")), m(6, m(1, Buffer.from("Label"))), v(9, 1)])),
    m(8, Buffer.concat([m(1, Buffer.alloc(0)), m(6, m(1, Buffer.alloc(0)))])),
    m(8, Buffer.concat([m(1, Buffer.from("   \t\n")), m(6, m(1, Buffer.from("   \t\n")))])),
    m(8, Buffer.concat([m(1, Buffer.from("ok\0nul")), m(6, m(1, Buffer.from("ok\0nul")))])),
    m(8, Buffer.concat([m(1, Buffer.from("\ufeffThinking")), m(6, m(1, Buffer.from("\ufeffThinking")))])),
    m(8, Buffer.concat([m(1, Buffer.from("\u200b\u200c")), m(6, m(1, Buffer.from("\u200b\u200c")))])),
    m(8, Buffer.concat([m(1, Buffer.from("a".repeat(16385))), m(6, m(1, Buffer.from("a".repeat(16385))))])),
    m(8, Buffer.concat([m(1, Buffer.from([0xff, 0xfe])), m(6, m(1, Buffer.from([0xff, 0xfe])))])),
    m(8, m(2, Buffer.concat([m(1, Buffer.from("\ufeffgoogle")), v(3, 2)]))),
  ];
  for (const badStatus of badStatuses) {
    const report = await runNativeSearchDiagnostic({
      getAccessToken: async () => "token",
      openTurn: () => synthetic([
        { type: "frame", bytes: buildNeonFrame({ thinking: 1, extraStatuses: [badStatus] }) },
        { type: "end", httpStatus: 200, grpcStatus: 0 },
      ]),
      query: "Reject malformed status",
      model: "gemini-neon",
      thinkingLevel: 1,
      allowNativeTools: true,
    });
    assert.equal(report.ok, true);
    assert.ok(report.otherToolStatusCount > 0, "expected otherToolStatusCount > 0 for non-exact field 8");
  }

  // 4. youtube_tool mode stays strictly fail-closed even on exact benign thought-summary shape
  const ytFrame = m(
    1003,
    m(
      1,
      Buffer.concat([
        m(1, Buffer.concat([m(1, Buffer.from("r-yt")), m(2, m(1, Buffer.from("YT answer")))])),
        thoughtSummaryStatus("Thinking about video"),
        m(30, Buffer.from("Used 4 Hydrogen model")),
        v(9, 1),
        v(11, 0),
        v(31, 0),
        v(41, 1),
        v(42, 1),
      ]),
    ),
  );
  const ytReport = await runNativeSearchDiagnostic({
    getAccessToken: async () => "token",
    openTurn: () => synthetic([{ type: "frame", bytes: ytFrame }, { type: "end", httpStatus: 200, grpcStatus: 0 }]),
    query: "Summarize https://youtu.be/dQw4w9WgXcQ",
    model: "gemini-helium",
    thinkingLevel: 1,
    toolMode: "youtube_tool",
    allowNativeTools: true,
  });
  assert.equal(ytReport.ok, true);
  assert.equal(ytReport.otherToolStatusCount, 1);
});
