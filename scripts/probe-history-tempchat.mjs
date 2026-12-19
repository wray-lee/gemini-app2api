#!/usr/bin/env node
/**
 * Upstream probe: checks whether Google Gemini still forces explicit models to Auto when:
 *   1) temporaryChat = true  (History ON)
 *   2) Gemini History = OFF  (temporaryChat = false)
 *
 * Safe by default: never mutates History unless --toggle-history is explicitly passed.
 * When --toggle-history is passed, the original History state is ALWAYS restored in finally
 * with read-back verification. Non-temporary probe turns are deleted via DeleteConversation.
 */
import { pathToFileURL } from "node:url";
import {
  buildModelSpec,
  formatMode,
  formatThinking,
  formatTier,
  inspectAccount,
  loadProbeAccounts,
  parseCliArgs,
  probeNativeTurn,
  renderTable,
  resolveAccessToken,
  setHistoryVerified,
  sleep,
} from "./lib/upstream-probe.mjs";

const DEFAULT_MODELS = ["gemini-neon", "gemini-helium"];

function printHelp() {
  console.log(`Usage: node scripts/probe-history-tempchat.mjs [options]

Tests whether Google Gemini forces explicit models to route to Auto (mode 6) under:
  1. temporaryChat = true  (while History is ON)
  2. Gemini History = OFF  (with temporaryChat = false)

Options:
  --account <id|index|tier>  Select one account from Gateway state.json (default: first enabled)
  --models <csv>             Explicit models to probe (default: gemini-neon,gemini-helium)
  --toggle-history           Temporarily toggle History OFF/ON to run all 3 scenarios, then
                             ALWAYS restore the original History state in finally (verified)
  --state <path>             Explicit Gateway state.json path (read-only)
  --auth <path>              Explicit standalone MCP/Pi auth.json path (read-only)
  --delay <ms>               Delay between upstream probe calls (default: 800)
  --timeout <ms>             Per-turn timeout in ms (default: 45000)
  --no-cleanup               Keep non-temporary probe conversations in Gemini History
  --json                     Emit machine-readable JSON instead of tables
  --help                     Show this help message

Examples:
  # Read-only check (baseline + temporaryChat=true; also checks History OFF if already off)
  npm run probe:history-tempchat

  # Full check including temporary History OFF -> probe -> auto-restore History ON
  npm run probe:history-tempchat -- --toggle-history

  # Test a specific account and include Carbon
  npm run probe:history-tempchat -- --account 0 --models gemini-neon,gemini-helium,gemini-carbon --toggle-history
`);
}

export function summarizeHistoryTempchatResults(scenarios) {
  const baseline = scenarios.filter((s) => s.scenario === "history_on_normal");
  const tempChat = scenarios.filter((s) => s.scenario === "history_on_tempchat");
  const histOff = scenarios.filter((s) => s.scenario === "history_off_normal");

  const anyBaselineExact = baseline.some((r) => r.classification.verdict === "exact");
  const tempChatExactModels = tempChat
    .filter((r) => r.classification.verdict === "exact")
    .map((r) => r.requested.model);
  const tempChatForcedAuto =
    tempChat.length > 0 && tempChat.every((r) => r.classification.downgradedToAuto);
  const histOffForcedAuto =
    histOff.length > 0 && histOff.every((r) => r.classification.downgradedToAuto);
  const histOffExactModels = histOff
    .filter((r) => r.classification.verdict === "exact")
    .map((r) => r.requested.model);

  return {
    anyBaselineExact,
    tempChatTested: tempChat.length > 0,
    tempChatForcedAuto,
    canSwitchBackToTempChat:
      tempChat.length > 0 && tempChatExactModels.length === tempChat.length && !tempChatForcedAuto,
    tempChatExactModels,
    historyOffTested: histOff.length > 0,
    historyOffForcedAuto: histOff.length > 0 ? histOffForcedAuto : null,
    historyOffExactModels: histOffExactModels,
  };
}

export async function runHistoryTempchatProbe(
  account,
  {
    models = DEFAULT_MODELS,
    toggleHistory = false,
    delayMs = 800,
    timeoutMs = 45_000,
    cleanup = true,
    deps = {},
  } = {},
) {
  const getToken = deps.resolveAccessToken || resolveAccessToken;
  const inspect = deps.inspectAccount || inspectAccount;
  const probe = deps.probeNativeTurn || probeNativeTurn;
  const setHistory = deps.setHistoryVerified || setHistoryVerified;
  const wait = deps.sleep || sleep;

  const token = await getToken(account);
  const info = await inspect(token);
  const initialHistory = info.history.ok ? info.history.enabled : null;
  let currentHistory = initialHistory;
  let historyMutated = false;
  let restored = null;
  let restoreError = null;
  const scenarios = [];

  const runBatch = async (scenarioName, temporaryChat) => {
    for (const modelId of models) {
      const spec = buildModelSpec(modelId, { temporaryChat });
      const res = await probe(token, spec, { timeoutMs, cleanup });
      scenarios.push({ scenario: scenarioName, historyState: currentHistory, ...res });
      if (delayMs > 0) await wait(delayMs);
    }
  };

  try {
    if (initialHistory === true) {
      await runBatch("history_on_normal", false);
      await runBatch("history_on_tempchat", true);
      if (toggleHistory) {
        historyMutated = true;
        await setHistory(token, false);
        currentHistory = false;
        await runBatch("history_off_normal", false);
      }
    } else if (initialHistory === false) {
      await runBatch("history_off_normal", false);
      if (toggleHistory) {
        historyMutated = true;
        await setHistory(token, true);
        currentHistory = true;
        await runBatch("history_on_normal", false);
        await runBatch("history_on_tempchat", true);
      } else {
        await runBatch("history_off_tempchat", true);
      }
    } else {
      // Unknown history state: still probe normal vs tempChat without mutating anything.
      await runBatch("history_unknown_normal", false);
      await runBatch("history_unknown_tempchat", true);
    }
  } finally {
    if (historyMutated && typeof initialHistory === "boolean") {
      try {
        await setHistory(token, initialHistory);
        currentHistory = initialHistory;
        restored = true;
      } catch (err) {
        // Retry once after a short settle delay so we never leave History mutated on transient hiccups.
        try {
          await wait(1200);
          await setHistory(token, initialHistory);
          currentHistory = initialHistory;
          restored = true;
        } catch (retryErr) {
          restored = false;
          restoreError = retryErr?.message || err?.message || "Failed to restore History";
          process.stderr.write(
            `[probe-history-tempchat] WARNING: failed to restore Gemini History to ${initialHistory} for ${account.tag}: ${restoreError}\n`,
          );
        }
      }
    }
  }

  return {
    account: {
      tag: account.tag,
      source: account.source,
      tier: info.subscription.tier,
      tierLabel: formatTier(info.subscription),
      initialHistory,
      memoryEnabled: info.memory.ok ? info.memory.enabled : null,
      historyMutated,
      restored,
      restoreError,
    },
    scenarios,
    summary: summarizeHistoryTempchatResults(scenarios),
  };
}

function formatScenarioLabel(name) {
  switch (name) {
    case "history_on_normal":
      return "History=ON, tempChat=false";
    case "history_on_tempchat":
      return "History=ON, tempChat=true";
    case "history_off_normal":
      return "History=OFF, tempChat=false";
    case "history_off_tempchat":
      return "History=OFF, tempChat=true";
    case "history_unknown_normal":
      return "History=?, tempChat=false";
    case "history_unknown_tempchat":
      return "History=?, tempChat=true";
    default:
      return name;
  }
}

async function main() {
  const { opts } = parseCliArgs(process.argv.slice(2));
  if (opts.help || opts.h) {
    printHelp();
    return;
  }
  const models =
    typeof opts.models === "string" && opts.models.trim()
      ? opts.models.split(",").map((s) => s.trim()).filter(Boolean)
      : DEFAULT_MODELS;
  const toggleHistory = opts["toggle-history"] === true;
  const delayMs = opts.delay !== undefined ? Number(opts.delay) : 800;
  const timeoutMs = opts.timeout !== undefined ? Number(opts.timeout) : 45_000;
  const cleanup = opts["no-cleanup"] !== true;
  const jsonOutput = opts.json === true;

  const accounts = loadProbeAccounts({
    statePath: typeof opts.state === "string" ? opts.state : null,
    authPath: typeof opts.auth === "string" ? opts.auth : null,
    accountFilter: typeof opts.account === "string" ? opts.account : null,
  });
  const target = accounts[0];

  if (!jsonOutput) {
    console.log(`Target account: ${target.tag} [${target.source}]`);
    console.log(`Models: ${models.join(", ")} | toggleHistory=${toggleHistory} | cleanup=${cleanup}\n`);
  }

  const report = await runHistoryTempchatProbe(target, {
    models,
    toggleHistory,
    delayMs,
    timeoutMs,
    cleanup,
  });

  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const a = report.account;
    console.log(
      `Account status: tier=${a.tierLabel}, initialHistory=${a.initialHistory}, memory=${a.memoryEnabled}`,
    );
    if (a.historyMutated) {
      console.log(
        a.restored
          ? `History restoration: OK (restored back to ${a.initialHistory} and verified via read-back)`
          : `History restoration: FAILED (${a.restoreError}) — please check Google Gemini Activity!`,
      );
    }
    console.log("");

    const rows = report.scenarios.map((r) => [
      formatScenarioLabel(r.scenario),
      r.requested.model,
      `${formatMode(r.requested.modeCategory)} t=${formatThinking(r.requested.thinkingLevel)}`,
      r.actual.error
        ? `ERR ${r.actual.error.code}`
        : `${formatMode(r.actual.resolvedModeCategory)} t=${formatThinking(r.actual.thinkingLevel)}`,
      r.actual.attribution || (r.actual.error ? r.actual.error.message.slice(0, 48) : "-"),
      r.classification.verdict,
      r.cleanedUp === null ? "-" : r.cleanedUp ? "deleted" : "failed",
    ]);

    console.log(
      renderTable(
        ["Scenario", "Model", "Requested", "Upstream Actual", "Attribution / Error", "Verdict", "Cleanup"],
        rows,
      ),
    );
    console.log("");

    const s = report.summary;
    console.log("=== Verdict ===");
    if (s.tempChatTested) {
      console.log(
        `- tempChat=true forces Auto? ${s.tempChatForcedAuto ? "YES (still forced to Auto)" : "NO"} | Can switch back to tempChat=true? ${s.canSwitchBackToTempChat ? "YES! Upstream honored explicit models under tempChat=true" : "NO"}`,
      );
    } else {
      console.log(
        `- tempChat=true (with History=ON): SKIPPED because initial History was ${a.initialHistory}. Re-run with --toggle-history to test.`,
      );
    }
    if (s.historyOffTested) {
      console.log(
        `- History=OFF forces Auto? ${s.historyOffForcedAuto ? "YES (still forced to Auto)" : `NO (exact models: ${s.historyOffExactModels.join(", ") || "none"})`}`,
      );
    } else {
      console.log(
        `- History=OFF: SKIPPED (read-only mode). Re-run with --toggle-history to temporarily toggle History OFF, test, and auto-restore ON.`,
      );
    }
  }

  if (report.account.historyMutated && report.account.restored === false) {
    process.exitCode = 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[probe-history-tempchat] ${err?.message || err}`);
    process.exit(1);
  });
}
