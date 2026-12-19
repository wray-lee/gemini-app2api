#!/usr/bin/env node
/**
 * Upstream probe: tests which Gemini models & thinking levels each signed-in account
 * can actually execute upstream, grouped by Google subscription tier (Free / Plus / Pro / Ultra),
 * and highlights any drift against current static tier routing rules in src/gateway/subscription.mjs.
 *
 * Read-only on state.json / auth.json; never prints tokens or raw account emails;
 * cleans up non-temporary probe turns via best-effort DeleteConversation.
 */
import { pathToFileURL } from "node:url";
import {
  buildModelSpec,
  detectTierPolicyDrift,
  formatMode,
  formatThinking,
  formatTier,
  inspectAccount,
  loadProbeAccounts,
  parseCliArgs,
  probeNativeTurn,
  renderTable,
  resolveAccessToken,
  sleep,
} from "./lib/upstream-probe.mjs";

export const DEFAULT_MODEL_PROBES = Object.freeze([
  { id: "gemini-auto", label: "auto" },
  { id: "gemini-helium-low", label: "helium-low (t=1)" },
  { id: "gemini-helium", label: "helium (t=2)" },
  { id: "gemini-neon", label: "neon (t=2)" },
  { id: "gemini-carbon", label: "carbon (t=2)" },
  { id: "gemini-flash-lite", label: "flash-lite (m=6)" },
]);

function printHelp() {
  console.log(`Usage: node scripts/probe-account-models.mjs [options]

Probes real upstream model & thinking-level eligibility for each signed-in account
(Free / AI Plus / AI Pro / AI Ultra), prints a Tier x Model matrix, and flags any
behavior drift compared to src/gateway/subscription.mjs static tier exclusions.

Options:
  --account <filter>      Filter accounts by id, index (#0 / 0), or cached tier (free,plus,pro,ultra);
                          comma-separated list supported (default: all enabled signed-in accounts)
  --include-disabled      Include disabled accounts from Gateway state.json
  --models <csv>          Models to probe (default: gemini-auto,gemini-helium-low,gemini-helium,gemini-neon,gemini-carbon,gemini-flash-lite)
  --include-neon-low      Also probe gemini-neon at thinkingLevel=1 (distinguishes Neon low vs high)
  --state <path>          Explicit Gateway state.json path (read-only)
  --auth <path>           Explicit standalone MCP/Pi auth.json path (read-only)
  --delay <ms>            Delay between upstream probe calls (default: 800)
  --timeout <ms>          Per-turn timeout in ms (default: 45000)
  --no-cleanup            Keep non-temporary probe conversations in Gemini History
  --json                  Emit machine-readable JSON instead of tables
  --help                  Show this help message

Examples:
  # Probe every enabled account in your Gateway pool (or standalone MCP auth.json)
  npm run probe:account-models

  # Probe only Free and Plus accounts (by cached tier or index)
  npm run probe:account-models -- --account free,plus
  npm run probe:account-models -- --account 0,1 --include-neon-low

  # Probe a standalone agy-gemini-app / MCP auth.json directly
  npm run probe:account-models -- --auth ~/.gemini-app2api-mcp/antigravity/auth.json
`);
}

export function buildModelProbePlan({ models = null, includeNeonLow = false } = {}) {
  const list =
    Array.isArray(models) && models.length
      ? models.map((id) => ({ id, label: id.replace(/^gemini-/, ""), overrides: {} }))
      : DEFAULT_MODEL_PROBES.map((item) => ({ id: item.id, label: item.label, overrides: {} }));
  if (includeNeonLow) {
    const idx = list.findIndex((item) => item.id === "gemini-neon");
    const extra = { id: "gemini-neon", label: "neon-low (t=1)", overrides: { thinkingLevel: 1 } };
    if (idx >= 0) list.splice(idx, 0, extra);
    else list.push(extra);
  }
  return list;
}

export async function runAccountModelProbe(
  accounts,
  {
    plan = buildModelProbePlan(),
    delayMs = 800,
    timeoutMs = 45_000,
    cleanup = true,
    deps = {},
    onProgress = null,
  } = {},
) {
  const getToken = deps.resolveAccessToken || resolveAccessToken;
  const inspect = deps.inspectAccount || inspectAccount;
  const probe = deps.probeNativeTurn || probeNativeTurn;
  const wait = deps.sleep || sleep;

  const accountReports = [];
  for (const account of accounts) {
    onProgress?.(`Probing ${account.tag} ...`);
    let token;
    try {
      token = await getToken(account);
    } catch (err) {
      accountReports.push({
        account: {
          tag: account.tag,
          id: account.id,
          source: account.source,
          tier: "unknown",
          tierLabel: "Unknown",
          historyEnabled: null,
          memoryEnabled: null,
          authError: err?.message || String(err),
        },
        probes: [],
        drifts: [],
      });
      continue;
    }

    const info = await inspect(token);
    const probes = [];
    for (const item of plan) {
      const spec = buildModelSpec(item.id, item.overrides);
      const res = await probe(token, spec, { timeoutMs, cleanup });
      probes.push({ label: item.label, ...res });
      if (delayMs > 0) await wait(delayMs);
    }

    // Only compute tier-policy drift when History is NOT confirmed OFF
    // (History OFF forces Auto regardless of subscription tier).
    const historyConfirmedOff = info.history.ok && info.history.enabled === false;
    const canonicalProbes = probes.filter((p) => p.label !== "neon-low (t=1)");
    const drifts = historyConfirmedOff
      ? []
      : detectTierPolicyDrift(info.subscription.tier, canonicalProbes);

    accountReports.push({
      account: {
        tag: account.tag,
        id: account.id,
        source: account.source,
        tier: info.subscription.tier,
        tierLabel: formatTier(info.subscription),
        nativeTierName: info.subscription.nativeTierName,
        promo: info.subscription.promo,
        isForced: info.subscription.isForced,
        historyEnabled: info.history.ok ? info.history.enabled : null,
        memoryEnabled: info.memory.ok ? info.memory.enabled : null,
        historyWarning: historyConfirmedOff
          ? "Gemini History is OFF on this account; Google may force Auto regardless of plan tier."
          : null,
      },
      probes,
      drifts,
    });
  }

  return {
    probedAt: new Date().toISOString(),
    plan: plan.map((p) => p.label),
    accounts: accountReports,
  };
}

function compactCell(probe) {
  if (!probe) return "-";
  const v = probe.classification.verdict;
  if (v === "exact" || v === "auto_ok") return `OK (t=${probe.actual.thinkingLevel ?? "-"})`;
  if (v === "thinking_pinned") {
    return `PINNED(t=${probe.actual.thinkingLevel ?? "-"})`;
  }
  if (v === "downgraded_auto") return `AUTO(m=${probe.actual.resolvedModeCategory ?? "-"})`;
  if (v === "different_model") return `DIFF(m=${probe.actual.resolvedModeCategory ?? "-"})`;
  return probe.classification.summary;
}

async function main() {
  const { opts } = parseCliArgs(process.argv.slice(2));
  if (opts.help || opts.h) {
    printHelp();
    return;
  }

  const customModels =
    typeof opts.models === "string" && opts.models.trim()
      ? opts.models.split(",").map((s) => s.trim()).filter(Boolean)
      : null;
  const plan = buildModelProbePlan({
    models: customModels,
    includeNeonLow: opts["include-neon-low"] === true,
  });
  const delayMs = opts.delay !== undefined ? Number(opts.delay) : 800;
  const timeoutMs = opts.timeout !== undefined ? Number(opts.timeout) : 45_000;
  const cleanup = opts["no-cleanup"] !== true;
  const jsonOutput = opts.json === true;

  const accounts = loadProbeAccounts({
    statePath: typeof opts.state === "string" ? opts.state : null,
    authPath: typeof opts.auth === "string" ? opts.auth : null,
    accountFilter: typeof opts.account === "string" ? opts.account : null,
    includeDisabled: opts["include-disabled"] === true,
  });

  if (!jsonOutput) {
    console.log(`Loaded ${accounts.length} account(s) from ${accounts[0].source}.`);
    console.log(`Probe matrix: ${plan.map((p) => p.label).join(", ")} | cleanup=${cleanup}\n`);
  }

  const report = await runAccountModelProbe(accounts, {
    plan,
    delayMs,
    timeoutMs,
    cleanup,
    onProgress: jsonOutput ? null : (msg) => console.error(msg),
  });

  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  for (const entry of report.accounts) {
    const a = entry.account;
    console.log(
      `\n--- ${a.tag} | tier=${a.tierLabel} | history=${a.historyEnabled} | memory=${a.memoryEnabled} ---`,
    );
    if (a.authError) {
      console.log(`  Auth error: ${a.authError}`);
      continue;
    }
    if (a.historyWarning) {
      console.log(`  WARNING: ${a.historyWarning}`);
    }
    const rows = entry.probes.map((p) => [
      p.label,
      `${formatMode(p.requested.modeCategory)} t=${formatThinking(p.requested.thinkingLevel)}${p.requested.smartModelSelection ? " [smart]" : ""}`,
      p.actual.error
        ? `ERR ${p.actual.error.code}`
        : `${formatMode(p.actual.resolvedModeCategory)} t=${formatThinking(p.actual.thinkingLevel)}`,
      p.actual.attribution || (p.actual.error ? p.actual.error.message.slice(0, 48) : "-"),
      p.classification.verdict,
      p.cleanedUp === null ? "-" : p.cleanedUp ? "deleted" : "failed",
    ]);
    console.log(
      renderTable(
        ["Probe", "Requested", "Upstream Actual", "Attribution / Error", "Verdict", "Cleanup"],
        rows,
      ),
    );
  }

  console.log("\n=== Tier x Model Summary Matrix ===");
  const matrixHeaders = ["Account", "Tier", "Hist", ...report.plan];
  const matrixRows = report.accounts.map((entry) => {
    const a = entry.account;
    const histCell = a.historyEnabled === true ? "ON" : a.historyEnabled === false ? "OFF" : "?";
    return [
      a.tag,
      a.tierLabel,
      histCell,
      ...report.plan.map((label) => compactCell(entry.probes.find((p) => p.label === label))),
    ];
  });
  console.log(renderTable(matrixHeaders, matrixRows));

  const allDrifts = report.accounts.flatMap((e) =>
    e.drifts.map((d) => ({ tag: e.account.tag, ...d })),
  );
  console.log("\n=== Policy Drift vs src/gateway/subscription.mjs ===");
  if (!allDrifts.length) {
    console.log("No drift detected (or accounts with History=OFF were skipped for drift checks).");
  } else {
    for (const d of allDrifts) {
      console.log(
        `[DRIFT] ${d.tag} (${d.tier}) x ${d.model}: static=${d.staticPolicy} vs upstream=${d.observed}${d.attribution ? ` [${d.attribution}]` : ""}`,
      );
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[probe-account-models] ${err?.message || err}`);
    process.exit(1);
  });
}
