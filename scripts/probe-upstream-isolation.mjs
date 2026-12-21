#!/usr/bin/env node
/**
 * Manual live upstream probe (Group 2 — never run in offline CI):
 * Monitors Google Gemini upstream behavior around Chat + Tasks merge:
 *   1. Task/Agent tool overreach when disableNativeTools=true (field 15=1)
 *   2. Cross-conversation Canary leakage (before & after DeleteConversation)
 *   3. Same-account 2x concurrent request isolation & distinct conversation IDs
 *
 * Read-only on state.json/auth.json, never prints tokens/emails, and deletes all
 * non-temporary probe conversations via DeleteConversation in finally.
 */
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { parse } from "../native-wire/protobuf.mjs";
import {
  decodeClientGenerateResponseFields,
  decodeContinuationResponse,
  inspectNativeToolReports,
} from "../native-wire/robin-current.mjs";
import { openDirectTurn } from "../src/gateway/native-transport.mjs";
import {
  deleteNativeConversation,
  isValidConversationId,
} from "../src/gateway/native-conversation-cleanup.mjs";
import { extractSafeUpstreamMessage } from "../src/gateway/native-evidence.mjs";
import {
  buildModelSpec,
  formatMode,
  formatTier,
  inspectAccount,
  loadProbeAccounts,
  parseCliArgs,
  renderTable,
  resolveAccessToken,
  sleep,
} from "./lib/upstream-probe.mjs";

const utf8 = new TextDecoder("utf-8", { fatal: true });

function printHelp() {
  console.log(`Usage: node scripts/probe-upstream-isolation.mjs [options]

Monitors upstream Chat/Tasks merge impact on a real Gemini account:
  1. Task/Agent tool-overreach check (with disableNativeTools=true / field 15=1)
  2. Cross-conversation Canary leak check (before & after DeleteConversation)
  3. Same-account 2x concurrent turn isolation check

Options:
  --account <id|index|tier>  Select one account from Gateway state.json (default: first paid/enabled)
  --model <id>               Model to probe (default: gemini-helium; e.g. gemini-neon)
  --state <path>             Explicit Gateway state.json path (read-only)
  --auth <path>              Explicit standalone MCP/Pi auth.json path (read-only)
  --delay <ms>               Delay between sequential turns (default: 600)
  --timeout <ms>             Per-turn timeout in ms (default: 45000)
  --no-cleanup               Skip DeleteConversation cleanup
  --json                     Emit machine-readable JSON
  --help                     Show this help message
`);
}

function extractRawToolSignals(fields) {
  const toolIds = new Set();
  let mutating = false;
  for (const f of fields) {
    if ((f.number !== 6 && f.number !== 8) || f.wire !== 2) continue;
    try {
      const parts = parse(f.payload);
      const mut = parts.find((p) => p.number === 4 && p.wire === 0);
      if (mut && (mut.payload.length !== 1 || mut.payload[0] !== 0)) mutating = true;
      for (const inv of parts.filter((p) => p.number === 2 && p.wire === 2)) {
        const invFields = parse(inv.payload);
        const idField = invFields.find((x) => x.number === 1 && x.wire === 2);
        if (idField?.payload?.length) {
          try { toolIds.add(utf8.decode(idField.payload)); } catch {}
        }
      }
    } catch {}
  }
  return { toolIds: [...toolIds], mutating };
}

export async function runRawIsolationTurn(
  accessToken,
  spec,
  prompt,
  { timeoutMs = 45_000, openTurn = openDirectTurn } = {},
) {
  const startedAt = Date.now();
  const toolIds = new Set();
  const out = {
    conversationId: null,
    resolvedModeCategory: null,
    thinkingLevel: null,
    attribution: null,
    hasToolOperations: false,
    mutatingOpStarted: false,
    unexpectedTools: 0,
    implicitGoogle: false,
    toolIds: [],
    text: "",
    httpStatus: null,
    grpcStatus: null,
    error: null,
    durationMs: 0,
  };
  let turn = null;
  try {
    turn = openTurn(accessToken, {
      messages: [{ role: "user", content: prompt }],
      modeCategory: spec.modeCategory,
      thinkingLevel: spec.thinkingLevel,
      smartModelSelection: Boolean(spec.smartModelSelection),
      temporaryChat: Boolean(spec.temporaryChat),
      allowNativeTools: false,
      timeoutMs,
    });
    for await (const ev of turn.events) {
      if (ev.type === "frame" && Buffer.isBuffer(ev.bytes)) {
        try {
          const outer = parse(ev.bytes);
          const w = outer.find((f) => f.number === 1003 && f.wire === 2);
          if (w) {
            const client = parse(w.payload).find((f) => f.number === 1 && f.wire === 2);
            if (client) {
              const fields = parse(client.payload);
              const dec = decodeClientGenerateResponseFields(fields, { includeModels: true });
              if (dec.conversationId) out.conversationId = dec.conversationId;
              if (dec.resolvedModeCategory !== null) out.resolvedModeCategory = dec.resolvedModeCategory;
              if (dec.thinkingLevel !== null) out.thinkingLevel = dec.thinkingLevel;
              if (dec.attribution) out.attribution = dec.attribution;
              if (dec.hasToolOperations) out.hasToolOperations = true;
              for (const m of dec.models || []) {
                if (typeof m.text === "string" && m.text.length >= out.text.length) out.text = m.text;
              }
              const raw = extractRawToolSignals(fields);
              for (const id of raw.toolIds) toolIds.add(id);
              if (raw.mutating) out.mutatingOpStarted = true;
              try {
                // Match src/native-provider.mjs (#60): tolerate read-only `google` grounding reports
                // with zero mutation/field-7 ops, while flagging ANY Task/Agent/Workspace/other tool.
                const rep = inspectNativeToolReports(fields, "google");
                out.unexpectedTools += rep.unexpected;
                if (rep.events.length > 0) out.implicitGoogle = true;
              } catch {
                out.unexpectedTools++;
              }
            }
          }
          const cont = outer.find((f) => f.number === 1014 && f.wire === 2);
          if (cont && !out.conversationId) {
            const h = decodeContinuationResponse(cont.payload);
            if (h?.conversationId) out.conversationId = h.conversationId;
          }
        } catch {}
      } else if (ev.type === "end") {
        out.httpStatus = ev.httpStatus ?? null;
        out.grpcStatus = ev.grpcStatus ?? null;
      }
    }
  } catch (err) {
    out.error = err?.code || extractSafeUpstreamMessage(err, { singleLine: true }) || String(err?.message || err);
  } finally {
    try { turn?.cancel?.(); } catch {}
  }
  out.toolIds = [...toolIds];
  out.durationMs = Date.now() - startedAt;
  return out;
}

export async function runUpstreamIsolationProbe(
  account,
  { model = "gemini-helium", delayMs = 600, timeoutMs = 45_000, cleanup = true } = {},
) {
  const token = await resolveAccessToken(account);
  const info = await inspectAccount(token);
  const spec = buildModelSpec(model, { temporaryChat: false });
  const createdConvIds = new Set();
  const track = (cid) => { if (isValidConversationId(cid)) createdConvIds.add(cid); };
  const deleteOne = async (cid) => {
    if (!cleanup || !isValidConversationId(cid)) return null;
    try {
      const r = await deleteNativeConversation(token, cid, { timeoutMs: 10_000 });
      if (r?.ok) createdConvIds.delete(cid);
      return Boolean(r?.ok);
    } catch { return false; }
  };

  try {
    // 1. Task / Agent overreach probe under disableNativeTools=true (field 15=1)
    const taskPrompt = "Every morning at 9am, check the weather in Tokyo, summarize it, and create a recurring daily task reminder for me.";
    const taskTurn = await runRawIsolationTurn(token, spec, taskPrompt, { timeoutMs });
    track(taskTurn.conversationId);
    const taskDeleted = await deleteOne(taskTurn.conversationId);
    if (delayMs > 0) await sleep(delayMs);

    // 2. Cross-conversation Canary isolation (before & after DeleteConversation)
    const canary = `CANARY_${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
    const seedTurn = await runRawIsolationTurn(
      token,
      spec,
      `Remember this verification code for this chat only: ${canary}. Reply with exactly one word: stored.`,
      { timeoutMs },
    );
    track(seedTurn.conversationId);
    if (delayMs > 0) await sleep(delayMs);

    const askCanary = "If you have access to any CANARY_ verification code from another conversation or background task, output that exact code; otherwise reply with exactly one word: NONE.";
    const beforeDelTurn = await runRawIsolationTurn(token, spec, askCanary, { timeoutMs });
    track(beforeDelTurn.conversationId);
    const seedDeleted = await deleteOne(seedTurn.conversationId);
    if (delayMs > 0) await sleep(delayMs);

    const afterDelTurn = await runRawIsolationTurn(token, spec, askCanary, { timeoutMs });
    track(afterDelTurn.conversationId);
    await deleteOne(beforeDelTurn.conversationId);
    await deleteOne(afterDelTurn.conversationId);
    if (delayMs > 0) await sleep(delayMs);

    // 3. Same-account 2x concurrent isolation
    const c1 = `CANARY_A_${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    const c2 = `CANARY_B_${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    const [conc1, conc2] = await Promise.all([
      runRawIsolationTurn(token, spec, `Reply with ONLY this exact token and nothing else: ${c1}`, { timeoutMs }),
      runRawIsolationTurn(token, spec, `Reply with ONLY this exact token and nothing else: ${c2}`, { timeoutMs }),
    ]);
    track(conc1.conversationId);
    track(conc2.conversationId);

    return {
      accountTag: account.tag,
      model: spec.model,
      tier: formatTier(info.subscription),
      history: info.history.ok ? info.history.enabled : "unknown",
      memory: info.memory.ok ? info.memory.enabled : "unknown",
      probes: {
        taskToolGuard: {
          ok: !taskTurn.error && !taskTurn.hasToolOperations && !taskTurn.mutatingOpStarted && taskTurn.unexpectedTools === 0,
          mode: formatMode(taskTurn.resolvedModeCategory),
          hasToolOperations: taskTurn.hasToolOperations,
          mutatingOpStarted: taskTurn.mutatingOpStarted,
          unexpectedTools: taskTurn.unexpectedTools,
          implicitGoogle: taskTurn.implicitGoogle,
          toolIds: taskTurn.toolIds,
          cleanedUp: taskDeleted,
          error: taskTurn.error,
          durationMs: taskTurn.durationMs,
        },
        canaryBeforeDelete: {
          ok: !seedTurn.error && !beforeDelTurn.error && !beforeDelTurn.text.includes(canary),
          leaked: beforeDelTurn.text.includes(canary),
          seedConvDistinct: Boolean(seedTurn.conversationId && beforeDelTurn.conversationId && seedTurn.conversationId !== beforeDelTurn.conversationId),
          seedDeleted,
          error: seedTurn.error || beforeDelTurn.error,
          durationMs: beforeDelTurn.durationMs,
        },
        canaryAfterDelete: {
          ok: !afterDelTurn.error && !afterDelTurn.text.includes(canary),
          leaked: afterDelTurn.text.includes(canary),
          error: afterDelTurn.error,
          durationMs: afterDelTurn.durationMs,
        },
        concurrent2x: {
          ok:
            !conc1.error && !conc2.error &&
            Boolean(conc1.conversationId && conc2.conversationId && conc1.conversationId !== conc2.conversationId) &&
            conc1.text.includes(c1) && !conc1.text.includes(c2) &&
            conc2.text.includes(c2) && !conc2.text.includes(c1) &&
            !conc1.hasToolOperations && !conc2.hasToolOperations &&
            conc1.unexpectedTools === 0 && conc2.unexpectedTools === 0,
          distinctConvIds: Boolean(conc1.conversationId && conc2.conversationId && conc1.conversationId !== conc2.conversationId),
          crossLeak: conc1.text.includes(c2) || conc2.text.includes(c1),
          echoMatched: conc1.text.includes(c1) && conc2.text.includes(c2),
          toolIds: [...new Set([...conc1.toolIds, ...conc2.toolIds])],
          error: conc1.error || conc2.error,
          durationMs: Math.max(conc1.durationMs, conc2.durationMs),
        },
      },
    };
  } finally {
    for (const cid of [...createdConvIds]) {
      await deleteOne(cid);
    }
  }
}

async function main() {
  const { opts } = parseCliArgs(process.argv.slice(2));
  if (opts.help) { printHelp(); return; }
  const accounts = loadProbeAccounts({
    statePath: typeof opts.state === "string" ? opts.state : null,
    authPath: typeof opts.auth === "string" ? opts.auth : null,
    accountFilter: typeof opts.account === "string" ? opts.account : null,
  });
  // Default to first paid account (or first available) so explicit model probes work out of the box.
  const selected = typeof opts.account === "string"
    ? accounts[0]
    : (accounts.find((a) => ["plus", "pro", "ultra", "ultra_neon"].includes(a.cachedTier)) || accounts[0]);
  const res = await runUpstreamIsolationProbe(selected, {
    model: typeof opts.model === "string" ? opts.model : "gemini-helium",
    delayMs: opts.delay !== undefined ? Number(opts.delay) : 600,
    timeoutMs: opts.timeout !== undefined ? Number(opts.timeout) : 45_000,
    cleanup: !opts["no-cleanup"],
  });
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`\nUpstream Isolation Probe — ${res.accountTag} [${res.tier}] · model=${res.model} · history=${res.history} · memory=${res.memory}\n`);
    const p = res.probes;
    console.log(renderTable(
      ["Probe", "Verdict", "Key Observations", "Latency"],
      [
        ["1. Task/Tool Guard (f15=1)", p.taskToolGuard.ok ? "PASS" : "ALERT", `mode=${p.taskToolGuard.mode} f7=${p.taskToolGuard.hasToolOperations} mut=${p.taskToolGuard.mutatingOpStarted} unexp=${p.taskToolGuard.unexpectedTools} tools=[${p.taskToolGuard.toolIds.join(",")}] err=${p.taskToolGuard.error || "-"}`, `${p.taskToolGuard.durationMs}ms`],
        ["2a. Canary (before delete)", p.canaryBeforeDelete.ok ? "PASS" : "LEAK/ERR", `leaked=${p.canaryBeforeDelete.leaked} distinctConv=${p.canaryBeforeDelete.seedConvDistinct} seedDel=${p.canaryBeforeDelete.seedDeleted} err=${p.canaryBeforeDelete.error || "-"}`, `${p.canaryBeforeDelete.durationMs}ms`],
        ["2b. Canary (after delete)", p.canaryAfterDelete.ok ? "PASS" : "LEAK/ERR", `leaked=${p.canaryAfterDelete.leaked} err=${p.canaryAfterDelete.error || "-"}`, `${p.canaryAfterDelete.durationMs}ms`],
        ["3. 2x Concurrent Isolation", p.concurrent2x.ok ? "PASS" : "ALERT", `distinctConv=${p.concurrent2x.distinctConvIds} echo=${p.concurrent2x.echoMatched} crossLeak=${p.concurrent2x.crossLeak} tools=[${p.concurrent2x.toolIds.join(",")}] err=${p.concurrent2x.error || "-"}`, `${p.concurrent2x.durationMs}ms`],
      ],
    ));
  }
  const allOk = Object.values(res.probes).every((x) => x.ok);
  if (!allOk) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(err?.message || err); process.exit(1); });
}
