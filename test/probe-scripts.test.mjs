import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { lengthDelimited as m, varintField as v } from "../native-wire/protobuf.mjs";
import { frameGrpcMessage } from "../native-wire/robin-current.mjs";
import {
  buildModelSpec,
  classifyProbeOutcome,
  detectTierPolicyDrift,
  loadProbeAccounts,
  probeNativeTurn,
} from "../scripts/lib/upstream-probe.mjs";
import {
  runHistoryTempchatProbe,
  summarizeHistoryTempchatResults,
} from "../scripts/probe-history-tempchat.mjs";
import {
  buildModelProbePlan,
  runAccountModelProbe,
} from "../scripts/probe-account-models.mjs";
import {
  parseLevelsArg,
  parseThinkingProbeCliArgs,
  classifyThinkingProbeRow,
  rawThinkingProbe,
  runThinkingLevelsProbe,
} from "../scripts/probe-thinking-levels.mjs";

const replyFrame = ({ text = "ok", mode = 3, thinking = 2, attribution = "Used 4 Neon High model", convId = "c_probe_1", downgrade = null, fallback = 0 }) =>
  m(
    1003,
    m(
      1,
      Buffer.concat([
        m(1, m(2, m(1, Buffer.from(text)))),
        m(2, m(1, Buffer.from(convId))),
        v(9, 1),
        v(11, fallback),
        ...(attribution ? [m(30, Buffer.from(attribution))] : []),
        ...(downgrade !== null ? [v(31, downgrade)] : []),
        v(41, mode),
        v(42, thinking),
      ]),
    ),
  );

test("classifyProbeOutcome distinguishes exact, thinking_pinned, downgraded_auto, different_model, and error", () => {
  const heliumHigh = buildModelSpec("gemini-helium");
  assert.equal(
    classifyProbeOutcome(heliumHigh, { resolvedModeCategory: 1, thinkingLevel: 2, attribution: "Used 4 Helium High model", downgradeReason: null, fallback: 0, error: null }).verdict,
    "exact",
  );
  // Free-tier Helium pinned to thinkingLevel=1 when high (2) was requested.
  const pinned = classifyProbeOutcome(heliumHigh, {
    resolvedModeCategory: 1,
    thinkingLevel: 1,
    attribution: "Used 4 Helium Low model",
    downgradeReason: null,
    fallback: 0,
    error: null,
  });
  assert.equal(pinned.verdict, "thinking_pinned");
  assert.equal(pinned.thinkingPinned, true);

  // Forced downgrade to Auto (mode 6).
  const neon = buildModelSpec("gemini-neon");
  const autoDowngrade = classifyProbeOutcome(neon, {
    resolvedModeCategory: 6,
    thinkingLevel: 0,
    attribution: "Used Auto",
    downgradeReason: 1,
    fallback: 1,
    error: null,
  });
  assert.equal(autoDowngrade.verdict, "downgraded_auto");
  assert.equal(autoDowngrade.downgradedToAuto, true);

  // Transport / precondition error.
  const errored = classifyProbeOutcome(neon, { error: { code: "NATIVE_PRECONDITION_REQUIRED" } });
  assert.equal(errored.verdict, "error");
});

test("detectTierPolicyDrift flags Free Neon allowed and Plus Neon/Helium changes accurately", () => {
  const freeProbes = [
    {
      requested: buildModelSpec("gemini-helium-low"),
      actual: { resolvedModeCategory: 1, thinkingLevel: 1, attribution: "Used 4 Helium Low model" },
      classification: { verdict: "exact", summary: "OK(mode=1 t=1)" },
    },
    {
      requested: buildModelSpec("gemini-helium"),
      actual: { resolvedModeCategory: 1, thinkingLevel: 1, attribution: "Used 4 Helium Low model" },
      classification: { verdict: "thinking_pinned", summary: "PINNED(mode=1 t=2->1)" },
    },
    {
      requested: buildModelSpec("gemini-neon"),
      actual: { resolvedModeCategory: 3, thinkingLevel: 2, attribution: "Used 4 Neon High model" },
      classification: { verdict: "exact", summary: "OK(mode=3 t=2)" },
    },
  ];
  const freeDrifts = detectTierPolicyDrift("free", freeProbes);
  assert.equal(freeDrifts.length, 1);
  assert.equal(freeDrifts[0].model, "gemini-neon");
  assert.equal(freeDrifts[0].kind, "now_allowed_upstream");

  // Plus account: Helium works, Neon downgraded -> matches current static policy (zero drift).
  const plusProbes = [
    {
      requested: buildModelSpec("gemini-helium"),
      actual: { resolvedModeCategory: 1, thinkingLevel: 2, attribution: "Used 4 Helium High model" },
      classification: { verdict: "exact", summary: "OK(mode=1 t=2)" },
    },
    {
      requested: buildModelSpec("gemini-neon"),
      actual: { resolvedModeCategory: 6, thinkingLevel: 0, attribution: "Used Auto" },
      classification: { verdict: "downgraded_auto", summary: "AUTO_DOWNGRADE(mode=6 t=0)" },
    },
  ];
  assert.deepEqual(detectTierPolicyDrift("plus", plusProbes), []);
});

test("probeNativeTurn decodes response frames and cleans up only non-temporary conversations", async () => {
  const deleted = [];
  const makeOpenTurn = (frame) => () => ({
    events: (async function* () {
      yield { type: "frame", bytes: frame };
      yield { type: "end", httpStatus: 200, grpcStatus: 0 };
    })(),
    cancel() {},
  });

  const normal = await probeNativeTurn("tok-1", buildModelSpec("gemini-neon", { temporaryChat: false }), {
    openTurn: makeOpenTurn(replyFrame({ mode: 3, thinking: 2, convId: "c_clean_me" })),
    deleteConv: async (_tok, convId) => {
      deleted.push(convId);
      return { ok: true };
    },
  });
  assert.equal(normal.classification.verdict, "exact");
  assert.equal(normal.cleanedUp, true);
  assert.deepEqual(deleted, ["c_clean_me"]);

  const temp = await probeNativeTurn("tok-1", buildModelSpec("gemini-neon", { temporaryChat: true }), {
    openTurn: makeOpenTurn(replyFrame({ mode: 6, thinking: 0, attribution: "Auto", convId: "c_temp" })),
    deleteConv: async (_tok, convId) => {
      deleted.push(convId);
      return { ok: true };
    },
  });
  assert.equal(temp.classification.verdict, "downgraded_auto");
  assert.equal(temp.cleanedUp, null);
  assert.deepEqual(deleted, ["c_clean_me"]);
});

test("runHistoryTempchatProbe never mutates History by default and ALWAYS restores History in finally when --toggle-history is set", async () => {
  const historyWrites = [];
  let currentHistory = true;
  const fakeAccount = { tag: "#0 (acc-0)", source: "gateway-state" };

  // 1. Default read-only mode: zero History writes.
  const readOnly = await runHistoryTempchatProbe(fakeAccount, {
    models: ["gemini-neon"],
    toggleHistory: false,
    delayMs: 0,
    deps: {
      resolveAccessToken: async () => "tok-1",
      inspectAccount: async () => ({
        subscription: { status: "ok", tier: "pro", nativeTierName: "TIER1", promo: null, isForced: false },
        history: { ok: true, enabled: true },
        memory: { ok: true, enabled: false },
      }),
      setHistoryVerified: async (_tok, val) => {
        historyWrites.push(val);
        currentHistory = val;
        return val;
      },
      probeNativeTurn: async (_tok, spec) => ({
        requested: spec,
        actual: spec.temporaryChat
          ? { resolvedModeCategory: 6, thinkingLevel: 0, attribution: "Auto", error: null }
          : { resolvedModeCategory: 3, thinkingLevel: 2, attribution: "Used 4 Neon High model", error: null },
        classification: classifyProbeOutcome(
          spec,
          spec.temporaryChat
            ? { resolvedModeCategory: 6, thinkingLevel: 0, attribution: "Auto", downgradeReason: 1, fallback: 1, error: null }
            : { resolvedModeCategory: 3, thinkingLevel: 2, attribution: "Used 4 Neon High model", downgradeReason: null, fallback: 0, error: null },
        ),
        cleanedUp: spec.temporaryChat ? null : true,
        durationMs: 1,
      }),
    },
  });
  assert.deepEqual(historyWrites, []);
  assert.equal(readOnly.summary.tempChatForcedAuto, true);
  assert.equal(readOnly.summary.canSwitchBackToTempChat, false);
  assert.equal(readOnly.summary.historyOffTested, false);

  // 2. --toggle-history mode: toggles OFF, probes, and restores ON even if a probe fails.
  const toggled = await runHistoryTempchatProbe(fakeAccount, {
    models: ["gemini-neon"],
    toggleHistory: true,
    delayMs: 0,
    deps: {
      resolveAccessToken: async () => "tok-1",
      inspectAccount: async () => ({
        subscription: { status: "ok", tier: "pro", nativeTierName: "TIER1", promo: null, isForced: false },
        history: { ok: true, enabled: true },
        memory: { ok: true, enabled: false },
      }),
      setHistoryVerified: async (_tok, val) => {
        historyWrites.push(val);
        currentHistory = val;
        return val;
      },
      probeNativeTurn: async (_tok, spec) => {
        const forcedAuto = spec.temporaryChat || currentHistory === false;
        const actual = forcedAuto
          ? { resolvedModeCategory: 6, thinkingLevel: 0, attribution: "Auto", downgradeReason: 1, fallback: 1, error: null }
          : { resolvedModeCategory: 3, thinkingLevel: 2, attribution: "Used 4 Neon High model", downgradeReason: null, fallback: 0, error: null };
        return {
          requested: spec,
          actual,
          classification: classifyProbeOutcome(spec, actual),
          cleanedUp: spec.temporaryChat ? null : true,
          durationMs: 1,
        };
      },
    },
  });
  assert.deepEqual(historyWrites, [false, true]);
  assert.equal(currentHistory, true);
  assert.equal(toggled.account.restored, true);
  assert.equal(toggled.summary.historyOffTested, true);
  assert.equal(toggled.summary.historyOffForcedAuto, true);
  assert.equal(toggled.summary.tempChatForcedAuto, true);

  // 3. Summary flips canSwitchBackToTempChat=true if upstream honors explicit models under tempChat=true.
  const canSwitchSummary = summarizeHistoryTempchatResults([
    {
      scenario: "history_on_tempchat",
      requested: buildModelSpec("gemini-neon", { temporaryChat: true }),
      classification: { verdict: "exact", downgradedToAuto: false },
    },
  ]);
  assert.equal(canSwitchSummary.canSwitchBackToTempChat, true);
});

test("loadProbeAccounts reads Gateway state.json read-only without exposing emails/labels, and runAccountModelProbe skips drift when History is OFF", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-accounts-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const statePath = path.join(tmpDir, "state.json");
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      accounts: [
        {
          id: "acc-free",
          label: "secret-personal-email@example.com",
          enabled: true,
          refreshToken: "rt-free",
          subscription: { status: "ok", tier: "free" },
        },
        {
          id: "acc-disabled",
          label: "disabled@example.com",
          enabled: false,
          refreshToken: "rt-dis",
        },
      ],
    }),
  );

  const loaded = loadProbeAccounts({ statePath });
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].id, "acc-free");
  assert.equal(loaded[0].tag.includes("secret-personal-email"), false);

  const plan = buildModelProbePlan({ models: ["gemini-neon", "gemini-helium"], includeNeonLow: true });
  assert.deepEqual(
    plan.map((p) => p.label),
    ["neon-low (t=1)", "neon", "helium"],
  );

  const report = await runAccountModelProbe(loaded, {
    plan: buildModelProbePlan({ models: ["gemini-neon"] }),
    delayMs: 0,
    deps: {
      resolveAccessToken: async () => "tok-free",
      inspectAccount: async () => ({
        subscription: { status: "ok", tier: "free", nativeTierName: "BASIC_USER", promo: null, isForced: false },
        history: { ok: true, enabled: false },
        memory: { ok: true, enabled: false },
      }),
      probeNativeTurn: async (_tok, spec) => ({
        requested: spec,
        actual: { resolvedModeCategory: 6, thinkingLevel: 0, attribution: "Auto", error: null },
        classification: { verdict: "downgraded_auto", downgradedToAuto: true, summary: "AUTO_DOWNGRADE(mode=6 t=0)" },
        cleanedUp: true,
        durationMs: 1,
      }),
    },
  });
  assert.ok(report.accounts[0].account.historyWarning);
  assert.deepEqual(report.accounts[0].drifts, [], "History=OFF accounts must not emit false tier policy drift");
});

test("probe-thinking-levels CLI validation, real protobuf/HTTP2 decoding, fail-closed framing, and cleanup accounting", async () => {
  // F3: strict fail-closed CLI arg parsing
  assert.equal(parseThinkingProbeCliArgs(["-h"]).help, true);
  assert.equal(parseThinkingProbeCliArgs(["--help"]).help, true);
  assert.deepEqual(parseThinkingProbeCliArgs(["--levels", "2,4,5,5"]).levels, [2, 4, 5]);
  for (const badArgs of [
    ["--account", "--levels", "4"],
    ["--levels"],
    ["--levels", "2,3,4"],
    ["--levels", "abc"],
    ["--timeout", "abc"],
    ["--delay"],
    ["--auth", "/tmp/a.json", "--account", "0"],
    ["--auth", "/tmp/a.json", "--state", "/tmp/s.json"],
    ["--unknown-flag"],
    ["stray-positional"],
  ]) {
    assert.throws(() => parseThinkingProbeCliArgs(badArgs), `expected rejection for ${badArgs.join(" ")}`);
  }
  assert.deepEqual(parseLevelsArg("2,3,4", { includeDeepThink: true }), [2, 3, 4]);

  // Helper: tiny EventEmitter HTTP/2 mock for real rawThinkingProbe decoder/lifecycle tests
  const makeMockConnect = (drive) => () => {
    const client = new EventEmitter();
    client.close = () => client.emit("close");
    client.destroy = () => client.emit("close");
    client.request = () => {
      const req = new EventEmitter();
      req.rstCode = 0;
      req.close = () => {};
      req.end = () => { queueMicrotask(() => drive(client, req)); };
      return req;
    };
    return client;
  };
  const makeFrame = ({ text, thought = null, mode = 3, thinking = 5, attribution = "Used 4 Neon XHigh model", completed = true, convId = "c_mock_1" }) =>
    frameGrpcMessage(
      m(
        1003,
        m(
          1,
          Buffer.concat([
            m(1, Buffer.concat([m(2, m(1, Buffer.from(text))), ...(thought ? [m(12, m(1, Buffer.from(thought)))] : [])])),
            m(2, m(1, Buffer.from(convId))),
            v(9, completed ? 1 : 0),
            v(11, 0),
            ...(attribution ? [m(30, Buffer.from(attribution))] : []),
            v(41, mode),
            v(42, thinking),
          ]),
        ),
      ),
    );

  // F1: Real Deep Think placeholder + field 12.1 thoughts detected (never misclassified as new_level_detected)
  const deepThinkPlaceholder = "I'm on it. Responses with Deep Think can take some time, so check back in a bit. https://googleusercontent.com/agentic_processing_chip/123";
  const f1Res = await rawThinkingProbe(
    "tok",
    { model: "gemini-neon", modeCategory: 3, thinkingLevel: 5, timeoutMs: 2_000 },
    {
      connect: makeMockConnect((_c, req) => {
        req.emit("response", { ":status": 200 });
        req.emit("data", makeFrame({ text: deepThinkPlaceholder, thought: "plan", mode: 3, thinking: 5 }));
        req.emit("trailers", { "grpc-status": "0" });
        req.emit("end");
        req.emit("close");
      }),
    },
  );
  assert.equal(f1Res.asyncDeepThink, true);
  assert.equal(f1Res.thoughtBytes, 4);
  assert.equal(f1Res.classification.verdict, "async_deep_think");
  assert.equal(f1Res.classification.newLevelDetected, false);

  // F2: Truncated trailing gRPC frame fails closed (never new_level_detected)
  const f2Res = await rawThinkingProbe(
    "tok",
    { model: "gemini-neon", modeCategory: 3, thinkingLevel: 5, timeoutMs: 2_000 },
    {
      connect: makeMockConnect((_c, req) => {
        req.emit("response", { ":status": 200 });
        req.emit("data", Buffer.concat([makeFrame({ text: "506", mode: 3, thinking: 5 }), Buffer.from([0, 0])]));
        req.emit("trailers", { "grpc-status": "0" });
        req.emit("end");
        req.emit("close");
      }),
    },
  );
  assert.equal(f2Res.classification.verdict, "error");
  assert.equal(f2Res.classification.newLevelDetected, false);

  // F4 & F5: Client error settles without crash; malformed grpc-message sanitized without URIError; timeout settles without close
  const f4Err = await rawThinkingProbe(
    "tok",
    { model: "gemini-neon", modeCategory: 3, thinkingLevel: 2, timeoutMs: 2_000 },
    {
      connect: makeMockConnect((client) => {
        client.emit("error", Object.assign(new Error("connect failed"), { code: "ECONNRESET" }));
      }),
    },
  );
  assert.equal(f4Err.classification.verdict, "error");
  assert.equal(f4Err.errCode, "ECONNRESET");

  const f4Timeout = await rawThinkingProbe(
    "tok",
    { model: "gemini-neon", modeCategory: 3, thinkingLevel: 2, timeoutMs: 20 },
    {
      connect: makeMockConnect(() => { /* never emits close */ }),
    },
  );
  assert.equal(f4Timeout.errCode, "TIMEOUT");

  const f5Res = await rawThinkingProbe(
    "tok",
    { model: "gemini-neon", modeCategory: 3, thinkingLevel: 2, timeoutMs: 2_000 },
    {
      connect: makeMockConnect((_c, req) => {
        req.emit("response", { ":status": 200, "grpc-status": "8", "grpc-message": "invalid%v alice@example.com" });
        req.emit("end");
        req.emit("close");
      }),
    },
  );
  assert.equal(f5Res.classification.verdict, "error");
  assert.equal(f5Res.grpcMessage.includes("alice@example.com"), false);
  assert.match(f5Res.grpcMessage, /\[email redacted\]/);

  // F7 & F8: Free / unknown history excluded; { ok: false } cleanup counted as failed; 429 stops remaining levels
  const deleted = [];
  const report = await runThinkingLevelsProbe(
    [
      { id: "acc-free", enabled: true },
      { id: "acc-hist-unknown", enabled: true },
      { id: "acc-pro", enabled: true },
    ],
    {
      models: ["gemini-neon"],
      levels: [2, 4, 5, 6],
      delayMs: 0,
      deps: {
        resolveAccessToken: async (acc) => `tok-${acc.id}`,
        inspectAccount: async (tok) => {
          if (tok === "tok-acc-free") return { subscription: { status: "ok", tier: "free" }, history: { ok: true, enabled: true } };
          if (tok === "tok-acc-hist-unknown") return { subscription: { status: "ok", tier: "pro" }, history: { ok: false, enabled: null } };
          return { subscription: { status: "ok", tier: "pro" }, history: { ok: true, enabled: true } };
        },
        rawThinkingProbe: async (tok, { model, modeCategory, thinkingLevel }) => {
          assert.equal(tok, "tok-acc-pro", "must skip free and unknown-history accounts");
          const isRateLimited = thinkingLevel === 5;
          const row = {
            model,
            reqMode: modeCategory,
            reqThinking: thinkingLevel,
            httpStatus: isRateLimited ? 429 : 200,
            grpcStatus: isRateLimited ? 8 : 0,
            streamEnded: true,
            complete: !isRateLimited,
            textLength: isRateLimited ? 0 : 3,
            resolvedMode: modeCategory,
            resolvedThinking: thinkingLevel,
            attribution: thinkingLevel === 4 ? "Used Neon Medium model" : "Used Neon High model",
            fallback: 0,
            downgrade: 0,
            elapsedMs: 10,
            convId: `c_lvl_${thinkingLevel}`,
          };
          return { ...row, classification: classifyThinkingProbeRow(row) };
        },
        deleteConversation: async (_tok, convId) => {
          deleted.push(convId);
          return convId === "c_lvl_4" ? { ok: false, code: "DELETE_FAILED" } : { ok: true };
        },
      },
    },
  );
  assert.equal(report.newLevelsDetected, false);
  assert.equal(report.cleanupAttemptedCount, 3);
  assert.equal(report.cleanedUpCount, 2);
  assert.equal(report.cleanupFailedCount, 1);
  assert.deepEqual(deleted, ["c_lvl_2", "c_lvl_4", "c_lvl_5"], "must abort level 6 after 429 on level 5");
  assert.equal(report.models[0].rows.length, 3);
  assert.ok(report.models[0].abortedReason);
});

test("probe CLI scripts render --help cleanly without network calls", () => {
  const h1 = execFileSync("node", ["scripts/probe-history-tempchat.mjs", "--help"], { encoding: "utf8" });
  assert.match(h1, /--toggle-history/);
  const h2 = execFileSync("node", ["scripts/probe-account-models.mjs", "--help"], { encoding: "utf8" });
  assert.match(h2, /--include-neon-low/);
  const h3 = execFileSync("node", ["scripts/probe-thinking-levels.mjs", "-h"], { encoding: "utf8" });
  assert.match(h3, /--include-deep-think/);
});
