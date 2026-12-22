#!/usr/bin/env node
/**
 * Manual live upstream probe (Group 2 — never run in offline CI):
 * Probes raw Robin `ClientGenerateRequest` field 48 (`thinkingLevel`) across
 * candidate values (default: 0, 1, 4, 2, 5, 6 — intentionally skipping 3/Deep Think
 * unless --include-deep-think is passed) to verify real upstream thinking levels
 * (`field 42` resolvedThinkingLevel, `field 30` attribution, `field 12.1` thoughts)
 * and detect if Google introduces a new synchronous `XHigh` level (`>= 5`).
 *
 * Read-only on state.json / auth.json; never prints tokens or account emails;
 * cleans up every non-temporary probe conversation via best-effort DeleteConversation.
 */
import crypto from "node:crypto";
import http2 from "node:http2";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { connectHttp2, resolveOutboundUserAgent } from "../src/gateway/outbound-proxy.mjs";
import {
  lengthDelimited as m,
  varintField as v,
  varint,
  parse,
} from "../native-wire/protobuf.mjs";
import {
  buildRequestMetadata,
  buildClientGenerate,
  GrpcMessageReader,
  frameGrpcMessage,
  decodeClientGenerateResponseFields,
  decodeContinuationResponse,
  NATIVE_VERSION,
} from "../native-wire/robin-current.mjs";
import {
  deleteNativeConversation,
  isValidConversationId,
} from "../src/gateway/native-conversation-cleanup.mjs";
import { decodeGrpcMessage, sanitizeUpstreamMessage } from "../src/gateway/native-evidence.mjs";
import { ASYNC_DEEP_THINK_PLACEHOLDER_RE } from "../src/gateway/native-idle.mjs";
import { inspectNativeOutput } from "../src/gateway/output-recovery.mjs";
import { isModelExcludedForTier } from "../src/gateway/subscription.mjs";
import { MODEL_MODES, canonicalModel, hasExpectedAttribution } from "../src/openai-contract.mjs";
import {
  formatMode,
  formatThinking,
  formatTier,
  inspectAccount,
  loadProbeAccounts,
  renderTable,
  resolveAccessToken,
  sleep,
} from "./lib/upstream-probe.mjs";

const NATIVE_ORIGIN = "https://robinfrontend-pa.googleapis.com";
const NATIVE_RPC = "/assistant.mobile.robin.RobinService/ProcessQuery";
const FRAME2_LEAD = Buffer.concat([v(1, 1), varint(1007n * 8n + 2n)]);
const FRAME2_INNER_TAG = varint(1n * 8n + 2n);
const FRAME3_WIRE = frameGrpcMessage(Buffer.concat([v(1, 1), m(1007, m(2, Buffer.alloc(0)))]));

export const DEFAULT_PROBE_MODELS = Object.freeze(["gemini-helium", "gemini-neon"]);
export const DEFAULT_THINKING_LEVELS = Object.freeze([0, 1, 4, 2, 5, 6]);
const DEFAULT_PROMPT = "What is 17 * 29 + 13? Reply with only the integer.";
const PAID_TIERS = new Set(["plus", "pro", "ultra", "ultra_neon"]);

function printHelp() {
  console.log(`Usage: node scripts/probe-thinking-levels.mjs [options]

Probes raw Robin ClientGenerateRequest field 48 (thinkingLevel) on a real Gemini
account to verify supported synchronous levels (0=off, 1=low, 4=medium, 2=high)
and detect if Google introduces a new synchronous XHigh level (5, 6, ...).

Options:
  --account <filter>      Account id, index (#0), or cached tier (incompatible with --auth)
  --models <csv>          Models to probe (default: gemini-helium,gemini-neon; e.g. add gemini-carbon)
  --levels <csv>          Comma-separated integer field-48 values (default: 0,1,4,2,5,6; 3 skipped unless --include-deep-think)
  --include-deep-think    Allow level 3 (async Deep Think) when explicitly listed in --levels
  --client-version <ver>  Override ROBINRequestMetadata clientVersion (default: ${NATIVE_VERSION})
  --state <path>          Explicit Gateway state.json path (read-only; incompatible with --auth)
  --auth <path>           Explicit standalone MCP/Pi auth.json path (read-only)
  --delay <ms>            Delay between sequential probe turns (0..60000, default: 700)
  --timeout <ms>          Per-turn timeout in ms (1000..600000, default: 45000)
  --no-cleanup            Skip DeleteConversation cleanup
  --json                  Emit machine-readable JSON
  -h, --help              Show this help message

Examples:
  npm run probe:thinking-levels
  npm run probe:thinking-levels -- --models gemini-neon --levels 2,4,5,6,7
  npm run probe:thinking-levels -- --client-version 1.170.0.0 --json
`);
}

export function parseLevelsArg(raw, { includeDeepThink = false } = {}) {
  if (raw === null || raw === undefined) return [...DEFAULT_THINKING_LEVELS];
  const trimmed = String(raw).trim();
  if (!trimmed) throw new Error("--levels requires a comma-separated list of integers");
  const parsed = trimmed
    .split(",")
    .map((s) => s.trim())
    .map((s) => {
      if (!/^\d+$/.test(s)) throw new Error(`Invalid thinking level "${s}": expected non-negative integer`);
      const n = Number(s);
      if (!Number.isSafeInteger(n) || n < 0 || n > 64) {
        throw new Error(`Thinking level out of range (0..64): ${n}`);
      }
      return n;
    });
  const unique = [...new Set(parsed)];
  if (!includeDeepThink && unique.includes(3)) {
    throw new Error("Level 3 (async Deep Think) is blocked by default; pass --include-deep-think to test it.");
  }
  return unique;
}

const VALUE_FLAGS = new Set(["--account", "--models", "--levels", "--client-version", "--state", "--auth", "--delay", "--timeout"]);
const BOOL_FLAGS = new Set(["--include-deep-think", "--no-cleanup", "--json", "--help", "-h"]);

function parseBoundedIntOption(raw, name, min, max) {
  if (!/^\d+$/.test(String(raw).trim())) {
    throw new Error(`Invalid ${name} "${raw}": expected integer in ${min}..${max}`);
  }
  const n = Number(String(raw).trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`Invalid ${name} "${raw}": expected integer in ${min}..${max}`);
  }
  return n;
}

export function parseThinkingProbeCliArgs(argv) {
  const opts = {
    help: false,
    includeDeepThink: false,
    noCleanup: false,
    json: false,
    account: null,
    models: null,
    levels: null,
    clientVersion: NATIVE_VERSION,
    state: null,
    auth: null,
    delayMs: 700,
    timeoutMs: 45_000,
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      opts.help = true;
      continue;
    }
    if (BOOL_FLAGS.has(token)) {
      if (token === "--include-deep-think") opts.includeDeepThink = true;
      else if (token === "--no-cleanup") opts.noCleanup = true;
      else if (token === "--json") opts.json = true;
      continue;
    }
    let flag = token;
    let value;
    const eq = token.indexOf("=");
    if (token.startsWith("--") && eq > 2) {
      flag = token.slice(0, eq);
      value = token.slice(eq + 1);
    }
    if (VALUE_FLAGS.has(flag)) {
      if (value === undefined) {
        if (i + 1 >= argv.length) throw new Error(`Option ${flag} requires a value`);
        const next = argv[i + 1];
        if (VALUE_FLAGS.has(next) || BOOL_FLAGS.has(next) || next.startsWith("--")) {
          throw new Error(`Option ${flag} requires a value (got ${next})`);
        }
        value = argv[++i];
      }
      if (!String(value).trim()) throw new Error(`Option ${flag} requires a non-empty value`);
      if (flag === "--account") opts.account = value.trim();
      else if (flag === "--models") opts.models = value.split(",").map((s) => s.trim()).filter(Boolean);
      else if (flag === "--levels") opts.levels = value.trim();
      else if (flag === "--client-version") opts.clientVersion = value.trim();
      else if (flag === "--state") opts.state = value.trim();
      else if (flag === "--auth") opts.auth = value.trim();
      else if (flag === "--delay") opts.delayMs = parseBoundedIntOption(value, "--delay", 0, 60_000);
      else if (flag === "--timeout") opts.timeoutMs = parseBoundedIntOption(value, "--timeout", 1_000, 600_000);
      continue;
    }
    if (token.startsWith("-")) throw new Error(`Unknown option: ${token}`);
    throw new Error(`Unexpected positional argument: ${token}`);
  }
  if (opts.help) return opts;
  if (opts.auth && opts.state) throw new Error("Cannot combine --auth and --state");
  if (opts.auth && opts.account) throw new Error("Cannot combine --auth with --account (standalone auth holds one account)");
  opts.models = opts.models && opts.models.length ? opts.models : [...DEFAULT_PROBE_MODELS];
  opts.levels = parseLevelsArg(opts.levels, { includeDeepThink: opts.includeDeepThink });
  return opts;
}

export function classifyThinkingProbeRow(row) {
  if (
    row.errCode ||
    row.httpStatus !== 200 ||
    row.grpcStatus !== 0 ||
    (row.rstCode !== null && row.rstCode !== undefined && row.rstCode !== 0)
  ) {
    return {
      verdict: "error",
      newLevelDetected: false,
      summary: `ERR(${row.errCode || (row.httpStatus !== 200 ? `http=${row.httpStatus}` : `grpc=${row.grpcStatus}`)})`,
    };
  }
  if (row.asyncDeepThink) {
    return {
      verdict: "async_deep_think",
      newLevelDetected: false,
      summary: "ASYNC_DEEP_THINK",
    };
  }
  if (row.streamEnded !== true || row.complete !== true || !(row.textLength > 0)) {
    return {
      verdict: "incomplete",
      newLevelDetected: false,
      summary: "INCOMPLETE",
    };
  }
  if (row.fallback === 1 || (row.downgrade !== null && row.downgrade !== undefined && row.downgrade !== 0)) {
    return {
      verdict: "mode_downgraded",
      newLevelDetected: false,
      summary: `DOWNGRADE(fb=${row.fallback ?? 0},dg=${row.downgrade ?? 0})`,
    };
  }
  if (row.resolvedMode !== row.reqMode) {
    return {
      verdict: "mode_downgraded",
      newLevelDetected: false,
      summary: `MODE_DOWNGRADE(${row.reqMode}->${row.resolvedMode ?? "null"})`,
    };
  }
  if (row.model && !hasExpectedAttribution(row.model, row.attribution)) {
    return {
      verdict: "attribution_mismatch",
      newLevelDetected: false,
      summary: "ATTRIBUTION_MISMATCH",
    };
  }
  if (row.resolvedThinking === row.reqThinking) {
    const isNew = row.reqThinking >= 5;
    return {
      verdict: isNew ? "new_level_detected" : "exact",
      newLevelDetected: isNew,
      summary: isNew ? `NEW_LEVEL_DETECTED(t=${row.resolvedThinking})` : `EXACT(t=${row.resolvedThinking})`,
    };
  }
  if (Number.isInteger(row.resolvedThinking)) {
    const isNew = row.resolvedThinking >= 5;
    return {
      verdict: isNew ? "new_level_detected" : "downgraded",
      newLevelDetected: isNew,
      summary: `MAPPED(${row.reqThinking}->${row.resolvedThinking})`,
    };
  }
  return {
    verdict: "incomplete",
    newLevelDetected: false,
    summary: "MISSING_THINKING_EVIDENCE",
  };
}

function buildRawInitial({ userText, modeCategory, thinkingLevel, clientVersion = NATIVE_VERSION }) {
  const metadata = {
    clientType: 21,
    languageCode: "en",
    interfaceLanguageCode: "en",
    clientVersion,
    clientInstanceId: crypto.randomUUID(),
    triggerType: 1,
    uiSource: 1,
  };
  const base = buildClientGenerate({
    userText,
    clientMetadata: metadata,
    temporaryChat: false,
    smartModelSelection: false,
    disableNativeTools: true,
  });
  const template = Buffer.concat([base, v(47, modeCategory), v(48, thinkingLevel)]);
  const initial = Buffer.concat([
    m(1, buildRequestMetadata(metadata)),
    m(1001, m(1, template)),
    m(1004, Buffer.alloc(0)),
  ]);
  return Buffer.concat([v(1, 1), m(1000, initial)]);
}

function buildWire(initial, text) {
  const textBytes = Buffer.from(text, "utf8");
  const innerLen = FRAME2_INNER_TAG.length + varint(textBytes.length).length + textBytes.length;
  const frame2 = Buffer.concat([FRAME2_LEAD, varint(innerLen), FRAME2_INNER_TAG, varint(textBytes.length), textBytes]);
  return Buffer.concat([frameGrpcMessage(initial), frameGrpcMessage(frame2), FRAME3_WIRE]);
}

function extractDisplayText(models) {
  if (!Array.isArray(models) || !models.length) return "";
  return models.map((item) => (typeof item?.text === "string" ? item.text : "")).join("");
}

export async function rawThinkingProbe(
  token,
  {
    model = null,
    modeCategory,
    thinkingLevel,
    prompt = DEFAULT_PROMPT,
    clientVersion = NATIVE_VERSION,
    timeoutMs = 45_000,
  },
  { connect = connectHttp2 } = {},
) {
  const t0 = performance.now();
  const initial = buildRawInitial({ userText: prompt, modeCategory, thinkingLevel, clientVersion });
  const wire = buildWire(initial, prompt);
  let client;
  try {
    client = connect(NATIVE_ORIGIN);
  } catch (e) {
    const row = {
      model,
      reqMode: modeCategory,
      reqThinking: thinkingLevel,
      httpStatus: null,
      grpcStatus: null,
      grpcMessage: sanitizeUpstreamMessage(String(e?.message || "")),
      errCode: e?.code || "CONNECT_ERROR",
      rstCode: null,
      streamEnded: false,
      elapsedMs: Math.round(performance.now() - t0),
      complete: false,
      resolvedMode: null,
      resolvedThinking: null,
      attribution: null,
      fallback: null,
      downgrade: null,
      thoughtBytes: 0,
      textLength: 0,
      asyncDeepThink: false,
      unknownFields: [],
      convId: null,
    };
    return { ...row, classification: classifyThinkingProbeRow(row) };
  }

  return await new Promise((resolve) => {
    let settled = false;
    let httpStatus = null;
    let grpcStatus = null;
    let grpcMessage = null;
    let text = "";
    let thoughtBytes = 0;
    let resolvedMode = null;
    let resolvedThinking = null;
    let attribution = null;
    let fallback = null;
    let downgrade = null;
    let convId = null;
    let complete = false;
    let streamEnded = false;
    let rstCode = null;
    let errCode = null;
    const unknownFields = new Set();
    const reader = new GrpcMessageReader({ maxBytes: 1024 * 1024, maxDecodedBytes: 8 * 1024 * 1024 });

    let req = null;
    let timer = null;

    const closeSessionBounded = () => {
      if (!client) return;
      const destroyTimer = setTimeout(() => {
        try { client.destroy?.(); } catch {}
      }, 250);
      destroyTimer.unref?.();
      client.once?.("close", () => clearTimeout(destroyTimer));
      try { client.close?.(); } catch { clearTimeout(destroyTimer); try { client.destroy?.(); } catch {} }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { req?.close?.(streamEnded ? http2.constants.NGHTTP2_NO_ERROR : http2.constants.NGHTTP2_CANCEL); } catch {}
      closeSessionBounded();
      const trimmed = text.trim();
      const row = {
        model,
        reqMode: modeCategory,
        reqThinking: thinkingLevel,
        httpStatus,
        grpcStatus,
        grpcMessage,
        errCode,
        rstCode,
        streamEnded,
        elapsedMs: Math.round(performance.now() - t0),
        complete,
        resolvedMode,
        resolvedThinking,
        attribution: attribution ? sanitizeUpstreamMessage(attribution) : null,
        fallback,
        downgrade,
        thoughtBytes,
        textLength: trimmed.length,
        asyncDeepThink: ASYNC_DEEP_THINK_PLACEHOLDER_RE.test(trimmed),
        unknownFields: [...unknownFields].sort((a, b) => a - b),
        convId,
      };
      resolve({ ...row, classification: classifyThinkingProbeRow(row) });
    };

    client.on("error", (e) => {
      if (!errCode) errCode = e?.code || "SESSION_ERROR";
      if (!grpcMessage && e?.message) grpcMessage = sanitizeUpstreamMessage(String(e.message));
      finish();
    });

    try {
      req = client.request({
        ":method": "POST",
        ":path": NATIVE_RPC,
        "content-type": "application/grpc",
        te: "trailers",
        "grpc-timeout": `${Math.max(1, Math.ceil(timeoutMs / 1000))}S`,
        "user-agent": resolveOutboundUserAgent(),
        authorization: `Bearer ${token}`,
      });
    } catch (e) {
      errCode = e?.code || "REQUEST_ERROR";
      grpcMessage = sanitizeUpstreamMessage(String(e?.message || ""));
      finish();
      return;
    }

    timer = setTimeout(() => {
      errCode = "TIMEOUT";
      finish();
    }, timeoutMs);

    const recordGrpcHeaders = (headers) => {
      if (headers[":status"] !== undefined) httpStatus = Number(headers[":status"]);
      if (headers["grpc-status"] !== undefined) grpcStatus = Number(headers["grpc-status"]);
      if (headers["grpc-message"] !== undefined) {
        grpcMessage = decodeGrpcMessage(String(headers["grpc-message"]));
      }
    };

    req.on("response", recordGrpcHeaders);
    req.on("trailers", recordGrpcHeaders);
    req.on("data", (chunk) => {
      if (settled) return;
      try {
        for (const msg of reader.push(chunk)) {
          const outer = parse(msg);
          for (const f of outer) {
            if (f.number === 1014 && f.wire === 2) {
              const c = decodeContinuationResponse(f.payload);
              if (c?.conversationId && isValidConversationId(c.conversationId)) convId = c.conversationId;
            }
            if (f.number === 1003 && f.wire === 2) {
              const inner = parse(f.payload);
              const f1 = inner.find((x) => x.number === 1 && x.wire === 2);
              if (!f1) continue;
              const fields = parse(f1.payload);
              const dec = decodeClientGenerateResponseFields(fields);
              const nextText = extractDisplayText(dec.models);
              if (nextText) text = nextText;
              const shape = inspectNativeOutput(fields);
              if (shape.nativeThoughtBytes > thoughtBytes) thoughtBytes = shape.nativeThoughtBytes;
              if (dec.resolvedModeCategory !== null) resolvedMode = dec.resolvedModeCategory;
              if (dec.thinkingLevel !== null) resolvedThinking = dec.thinkingLevel;
              if (dec.attribution) attribution = dec.attribution;
              for (const uf of dec.unknownFieldNumbers ?? []) unknownFields.add(uf);
              if (dec.fallback !== null) fallback = dec.fallback;
              if (dec.downgradeReason !== null) downgrade = dec.downgradeReason;
              if (dec.completed) complete = true;
              if (dec.conversationId && isValidConversationId(dec.conversationId)) convId = dec.conversationId;
            }
          }
        }
      } catch (e) {
        errCode = e?.code || "DECODE_ERR";
        if (!grpcMessage && e?.message) grpcMessage = sanitizeUpstreamMessage(String(e.message));
        finish();
      }
    });

    req.on("end", () => {
      streamEnded = true;
      try {
        reader.finish();
      } catch (e) {
        if (!errCode) errCode = e?.code || "TRUNCATED_FRAME";
      }
    });

    req.on("error", (e) => {
      if (!errCode) errCode = e?.code || "REQ_ERR";
      if (!grpcMessage && e?.message) grpcMessage = sanitizeUpstreamMessage(String(e.message));
      finish();
    });

    req.on("close", () => {
      if (Number.isInteger(req?.rstCode) && req.rstCode > 0) rstCode = req.rstCode;
      finish();
    });

    req.end(wire);
  });
}

function isStopAccountError(row) {
  return (
    row.httpStatus === 401 ||
    row.httpStatus === 403 ||
    row.httpStatus === 429 ||
    row.grpcStatus === 7 ||
    row.grpcStatus === 8 ||
    row.grpcStatus === 16
  );
}

export async function runThinkingLevelsProbe(
  accounts,
  {
    models = DEFAULT_PROBE_MODELS,
    levels = DEFAULT_THINKING_LEVELS,
    clientVersion = NATIVE_VERSION,
    delayMs = 700,
    timeoutMs = 45_000,
    cleanup = true,
    deps = {},
  } = {},
) {
  const getToken = deps.resolveAccessToken || resolveAccessToken;
  const inspect = deps.inspectAccount || inspectAccount;
  const probe = deps.rawThinkingProbe || rawThinkingProbe;
  const delConv = deps.deleteConversation || deleteNativeConversation;
  const wait = deps.sleep || sleep;

  const eligible = [];
  for (const acc of accounts) {
    if (acc.enabled === false) continue;
    try {
      const token = await getToken(acc);
      const info = await inspect(token);
      if (info?.history?.enabled !== true) continue;
      const tier = info?.subscription?.tier ?? "unknown";
      if (!PAID_TIERS.has(tier)) continue;
      eligible.push({
        token,
        tier,
        tierLabel: formatTier(info?.subscription),
        rank: ["ultra", "ultra_neon"].includes(tier) ? 0 : tier === "pro" ? 1 : 2,
      });
    } catch {
      // skip unreachable account
    }
  }
  eligible.sort((a, b) => a.rank - b.rank);
  if (!eligible.length) {
    throw new Error("No eligible paid account with confirmed Gemini History=ON found.");
  }

  let cleanupAttemptedCount = 0;
  let cleanedUpCount = 0;
  let cleanupFailedCount = 0;
  const cleanupTurnConv = async (token, convId) => {
    if (!cleanup || !convId) return;
    cleanupAttemptedCount++;
    try {
      const res = await delConv(token, convId);
      if (res?.ok === true) cleanedUpCount++;
      else cleanupFailedCount++;
    } catch {
      cleanupFailedCount++;
    }
  };

  const modelReports = [];
  let newLevelsDetected = false;

  for (const rawModel of models) {
    const model = canonicalModel(rawModel);
    const modeCategory = MODEL_MODES[model];
    if (!Number.isInteger(modeCategory)) {
      throw new Error(`Unsupported explicit model for thinking probe: "${rawModel}"`);
    }

    let chosen = null;
    let baseline = null;
    const baselineFailures = [];
    for (const cand of eligible) {
      if (isModelExcludedForTier(cand.tier, model)) continue;
      const res = await probe(cand.token, { model, modeCategory, thinkingLevel: 2, clientVersion, timeoutMs });
      await cleanupTurnConv(cand.token, res.convId);
      if (res.classification.verdict === "exact") {
        chosen = cand;
        baseline = res;
        break;
      }
      baselineFailures.push(`${cand.tierLabel}:${res.classification.summary}`);
      if (delayMs > 0) await wait(delayMs);
    }
    if (!chosen) {
      modelReports.push({
        model,
        modeCategory,
        error: baselineFailures.length
          ? `Baseline thinkingLevel=2 failed (${baselineFailures.join(", ")})`
          : `No eligible account tier supports ${model}`,
        rows: [],
      });
      continue;
    }

    const rows = [];
    let abortedReason = null;
    for (const lvl of levels) {
      if (lvl === 2 && baseline) {
        rows.push({ ...baseline, convId: undefined });
        continue;
      }
      if (delayMs > 0) await wait(delayMs);
      const res = await probe(chosen.token, { model, modeCategory, thinkingLevel: lvl, clientVersion, timeoutMs });
      await cleanupTurnConv(chosen.token, res.convId);
      if (res.classification.newLevelDetected) newLevelsDetected = true;
      rows.push({ ...res, convId: undefined });
      if (isStopAccountError(res)) {
        abortedReason = res.classification.summary;
        break;
      }
    }
    modelReports.push({
      model,
      modeCategory,
      tierLabel: chosen.tierLabel,
      ...(abortedReason ? { abortedReason } : {}),
      rows,
    });
  }

  return {
    clientVersion,
    levels: [...levels],
    newLevelsDetected,
    cleanupAttemptedCount,
    cleanedUpCount,
    cleanupFailedCount,
    models: modelReports,
  };
}

async function main() {
  const opts = parseThinkingProbeCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const accounts = loadProbeAccounts({
    accountFilter: opts.account,
    statePath: opts.state,
    authPath: opts.auth,
  });
  const report = await runThinkingLevelsProbe(accounts, {
    models: opts.models,
    levels: opts.levels,
    clientVersion: opts.clientVersion,
    delayMs: opts.delayMs,
    timeoutMs: opts.timeoutMs,
    cleanup: !opts.noCleanup,
  });

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(
    `\nRobin ThinkingLevel Probe (clientVersion=${report.clientVersion}, cleanup=${report.cleanedUpCount}/${report.cleanupAttemptedCount} ok${report.cleanupFailedCount ? `, ${report.cleanupFailedCount} failed` : ""})`,
  );
  for (const mReport of report.models) {
    console.log(`\n=== ${mReport.model} (${formatMode(mReport.modeCategory)})${mReport.tierLabel ? ` · ${mReport.tierLabel}` : ""} ===`);
    if (mReport.error) {
      console.log(`  SKIP: ${mReport.error}`);
      continue;
    }
    const headers = ["Req f48", "Resolved f42", "Attribution (f30)", "ThoughtB", "Elapsed", "Verdict"];
    const tableRows = mReport.rows.map((r) => [
      formatThinking(r.reqThinking),
      formatThinking(r.resolvedThinking),
      r.attribution || "-",
      String(r.thoughtBytes ?? 0),
      `${r.elapsedMs}ms`,
      r.classification.summary,
    ]);
    console.log(renderTable(headers, tableRows));
    if (mReport.abortedReason) {
      console.log(`  STOPPED EARLY: ${mReport.abortedReason}`);
    }
  }
  if (report.newLevelsDetected) {
    console.log("\n[!] NEW SYNCHRONOUS THINKING LEVEL (>=5) DETECTED UPSTREAM!");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("probe:thinking-levels failed:", sanitizeUpstreamMessage(String(err?.message || err)) || "unknown error");
    process.exit(1);
  });
}
