import test from "node:test";
import assert from "node:assert/strict";
import {
  resolvePostCompleteGraceMs,
  selectIdleDeadline,
  DEFAULT_POST_COMPLETE_GRACE_MS,
  DEFAULT_CONTINUATION_POST_COMPLETE_GRACE_MS,
  DEFAULT_MEDIA_CONTINUATION_POST_COMPLETE_GRACE_MS,
  NativeDirectProvider,
} from "../src/native-provider.mjs";
import {
  ContinuationCache,
  buildContinuationPlan,
  PREFIX_CACHE_BYPASS_REASONS,
} from "../src/gateway/continuation-cache.mjs";
import { createContinuationTurn } from "../src/gateway/continuation-turn.mjs";
import {
  contFrame,
  malformedContFrame,
  mockStaticTurn,
  pingTool,
  responseFrame,
  sendChat,
  setupPrefixCacheFixture,
  turnFromFrames,
} from "./helpers/prefix-cache-helpers.mjs";

test("pre-output stale handle (Frame 3 convId swap) and missing delta convId fall back seamlessly to Full Replay without tainting account health", async (t) => {
  const f = await setupPrefixCacheFixture(t, { accountCount: 1 });

  let step = 0;
  const openOpts = [];
  f.app.provider.openTurn = (_token, opts) => {
    const current = ++step;
    openOpts.push({ hasCont: Buffer.isBuffer(opts.continuation), len: opts.messages[0].content.length });
    if (current === 1) return turnFromFrames([contFrame("c_original_1", "tok_1"), responseFrame("Seeded ok", { convId: "c_original_1" })]);
    if (current === 2) return turnFromFrames([contFrame("c_brand_new_999", "tok_new"), responseFrame("NO_MEMORY", { convId: "c_brand_new_999" })]);
    return turnFromFrames([contFrame("c_reseeded_2", "tok_2"), responseFrame("Recovered via full replay!", { convId: "c_reseeded_2" })]);
  };

  const r1 = await sendChat(f, {
    model: "gemini-neon",
    messages: [{ role: "user", content: "Remember CODE-9911 " + "X".repeat(1500) }],
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-gemini-prefix-cache"), "seed");

  const r2 = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "user", content: "Remember CODE-9911 " + "X".repeat(1500) },
      { role: "assistant", content: "Seeded ok" },
      { role: "user", content: "What was the code?" },
    ],
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-gemini-prefix-cache"), "fallback");
  const j2 = await r2.json();
  assert.equal(j2.choices[0].message.content, "Recovered via full replay!");
  assert.equal(j2.usage.prompt_tokens_details, undefined);
  assert.equal(openOpts.length, 3);
  assert.equal(openOpts[1].hasCont, true);
  assert.equal(openOpts[2].hasCont, false);
  assert.ok(openOpts[2].len > openOpts[1].len);
  const acc = f.app.accounts.list()[0];
  assert.equal(f.app.accounts.record(acc.id).lastError ?? null, null);
  assert.equal(f.app.overview().prefixCache.fallbacks, 1);
  assert.equal(f.app.overview().prefixCache.entries, 1);

  // Missing 1014 and missing 1003.conversationId on delta -> pre-output fallback before any text.
  const fMissing = await setupPrefixCacheFixture(t, { accountCount: 1 });
  let mStep = 0;
  fMissing.app.provider.openTurn = () => {
    const n = ++mStep;
    if (n === 1) return turnFromFrames([contFrame("c_missing_1"), responseFrame("Seed ok", { convId: "c_missing_1" })]);
    if (n === 2) return turnFromFrames([responseFrame("UNVERIFIED_TEXT", { convId: null })]);
    return turnFromFrames([contFrame("c_missing_reseed"), responseFrame("Verified full replay", { convId: "c_missing_reseed" })]);
  };
  await sendChat(fMissing, { model: "gemini-neon", messages: [{ role: "user", content: "Turn 1" }] });
  const rMissing = await sendChat(fMissing, {
    model: "gemini-neon",
    messages: [
      { role: "user", content: "Turn 1" },
      { role: "assistant", content: "Seed ok" },
      { role: "user", content: "Turn 2" },
    ],
  });
  assert.equal(rMissing.status, 200);
  assert.equal(rMissing.headers.get("x-gemini-prefix-cache"), "fallback");
  assert.equal((await rMissing.json()).choices[0].message.content, "Verified full replay");
});

test("bypasses record low-cardinality reasons, eligible seeds emit no reason, and convId mismatch or tool-call suppression fails closed", async (t) => {
  const f = await setupPrefixCacheFixture(t, { accountCount: 1 });

  mockStaticTurn(f, [contFrame("c_bypass_1"), responseFrame('{"ok":true}', { convId: "c_bypass_1" })]);
  const bypassRes = await sendChat(f, {
    model: "gemini-neon",
    response_format: { type: "json_object" },
    messages: [{ role: "user", content: "Structured no-cache turn" }],
  });
  assert.equal(bypassRes.status, 200);
  assert.equal(bypassRes.headers.get("x-gemini-prefix-cache"), "bypass");
  assert.equal(bypassRes.headers.get("x-gemini-prefix-cache-reason"), "response_format");
  assert.equal(f.app.overview().prefixCache.entries, 0);
  assert.equal(f.app.overview().prefixCache.bypasses, 1);
  assert.equal(f.app.overview().requests[0].prefixCacheCommitRejection, undefined);
  assert.equal(f.app.overview().prefixCache.commitRejections, undefined);

  const bypassCases = [
    [null, "invalid_request"],
    [{ model: "gemini-neon", messages: [] }, "invalid_request"],
    [{ model: "gemini-neon", native_search: true, messages: [{ role: "user", content: "q" }] }, "native_search"],
    [{ model: "gemini-neon", native_youtube: true, messages: [{ role: "user", content: "q" }] }, "native_youtube"],
    [{ model: "gemini-neon", response_format: { type: "json_object" }, messages: [{ role: "user", content: "q" }] }, "response_format"],
    [{ model: "gemini-unknown", messages: [{ role: "user", content: "q" }] }, "unsupported_model"],
    [{ model: "gemini-neon", messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }] }, "trailing_assistant"],
    [{
      model: "gemini-neon",
      messages: [
        { role: "user", content: "collide" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_0123456789abcdef01234567", type: "function", function: { name: "f", arguments: "{}" } },
            { id: "call0123456789abcdef01234567", type: "function", function: { name: "f", arguments: "{}" } },
          ],
        },
        { role: "user", content: "next" },
      ],
    }, "tool_id_collision"],
  ];
  for (const [input, expectedReason] of bypassCases) {
    const plan = buildContinuationPlan(input);
    assert.equal(plan.eligible, false);
    assert.equal(plan.bypassReason, expectedReason);
    assert.ok(PREFIX_CACHE_BYPASS_REASONS.includes(expectedReason));
  }
  const eligiblePlan = buildContinuationPlan({ model: "gemini-neon", messages: [{ role: "user", content: "ok" }] });
  assert.equal(eligiblePlan.eligible, true);
  assert.equal(eligiblePlan.bypassReason, null);
  assert.ok(PREFIX_CACHE_BYPASS_REASONS.includes("media"));
  const mediaSeedPlan = buildContinuationPlan({
    model: "gemini-neon",
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }],
  });
  assert.equal(mediaSeedPlan.eligible, true);
  assert.equal(mediaSeedPlan.bypassReason, null);
  assert.equal(mediaSeedPlan.canSeed, true);
  assert.equal(mediaSeedPlan.canHit, false);

  mockStaticTurn(f, [contFrame("c_seed_noreason"), responseFrame("Seed reply", { convId: "c_seed_noreason" })]);
  const seedNoReason = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Eligible seed no reason" }] });
  assert.equal(seedNoReason.status, 200);
  assert.equal(seedNoReason.headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal(seedNoReason.headers.get("x-gemini-prefix-cache-reason"), null);
  await f.admin("settings", { method: "PATCH", body: { prefixCacheEnabled: false } });
  await f.admin("settings", { method: "PATCH", body: { prefixCacheEnabled: true } });

  // convId mismatch between 1014 and 1003 -> fail-closed non-commit + conv_mismatch reason
  mockStaticTurn(f, [contFrame("c_1014_id"), responseFrame("Mismatch reply", { convId: "c_1003_different" })]);
  const mismatchRes = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Check mismatch" }] });
  assert.equal(mismatchRes.status, 200);
  assert.equal(f.app.overview().prefixCache.entries, 0);
  assert.equal(f.app.overview().requests[0].prefixCacheCommitRejection, "conv_mismatch");

  // suppressed_after_valid_call -> fail-closed non-commit
  const hallu = [
    "```tool_call",
    '{"name":"ping","arguments":{}}',
    "```",
    "[Caller tool result]",
    '{"tool_call_id":"fake","content":"bad"}',
  ].join("\n");
  mockStaticTurn(f, [contFrame("c_supp_1"), responseFrame(hallu, { convId: "c_supp_1" })]);
  const suppRes = await sendChat(f, { model: "gemini-neon", tools: pingTool, messages: [{ role: "user", content: "Call ping" }] });
  assert.equal(suppRes.status, 200);
  assert.equal(f.app.overview().prefixCache.entries, 0);

  // EOF flush-only suppression (no trailing LF after [Caller tool result]) -> must NOT commit cursor
  const eofHallu = '```tool_call\n{"name":"ping","arguments":{}}\n```\n[Caller tool result]';
  mockStaticTurn(f, [contFrame("c_eof_supp"), responseFrame(eofHallu, { convId: "c_eof_supp" })]);
  const eofRes = await sendChat(f, { model: "gemini-neon", tools: pingTool, messages: [{ role: "user", content: "Ping EOF" }] });
  assert.equal(eofRes.status, 200);
  assert.equal(f.app.overview().prefixCache.entries, 0);
});

test("tool recovery retry skips seed and names seed_not_armed", async (t) => {
  const f = await setupPrefixCacheFixture(t, { accountCount: 1, allowAutomaticRecovery: true });
  let attempt = 0;
  f.app.provider.openTurn = () => {
    const n = ++attempt;
    const call = n === 1
      ? '```tool_call\n{"name":"ping","arguments":{bad}}\n```'
      : '```tool_call\n{"name":"ping","arguments":{}}\n```';
    return turnFromFrames([contFrame("c_recovered_1", "tok_recovered_1"), responseFrame(call, { convId: "c_recovered_1" })]);
  };
  const recovered = await sendChat(f, { model: "gemini-neon", tools: pingTool, messages: [{ role: "user", content: "Run ping" }] });
  assert.equal(recovered.status, 200);
  assert.equal(attempt, 2);
  assert.equal(f.app.overview().prefixCache.seeds, 0);
  assert.equal(f.app.overview().prefixCache.entries, 0);
  assert.equal(f.app.overview().requests[0].prefixCacheCommitRejection, "seed_not_armed");
  assert.deepEqual(f.app.overview().prefixCache.commitRejections, { seed_not_armed: 1 });
});

test("seed rejection names fixed reasons in request record and aggregate stats (missing / oversized / malformed / invalid_conv_id 1014 handles)", async (t) => {
  const f = await setupPrefixCacheFixture(t, { accountCount: 1 });

  mockStaticTurn(f, [responseFrame("No handle reply", { convId: "c_nohandle_1", completed: true })]);
  const r1 = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "First question" }] });
  assert.equal(r1.status, 200);
  assert.equal(f.app.overview().prefixCache.seeds, 0);
  assert.equal(f.app.overview().requests[0].prefixCacheCommitRejection, "no_handle");
  assert.deepEqual(f.app.overview().prefixCache.commitRejections, { no_handle: 1 });

  mockStaticTurn(f, [contFrame("c_huge_1", "H".repeat(5000)), responseFrame("Huge handle reply", { convId: "c_huge_1", completed: true })]);
  const r2 = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Second question" }] });
  assert.equal(r2.status, 200);
  assert.equal(f.app.overview().prefixCache.seeds, 0);
  assert.equal(f.app.overview().requests[0].prefixCacheCommitRejection, "handle_too_large");
  assert.deepEqual(f.app.overview().prefixCache.commitRejections, { no_handle: 1, handle_too_large: 1 });

  mockStaticTurn(f, [malformedContFrame("tok_without_conv"), responseFrame("Undecodable handle reply", { convId: "c_undecodable_1" })]);
  const r3 = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Undecodable handle" }] });
  assert.equal(r3.status, 200);
  assert.equal(f.app.overview().prefixCache.seeds, 0);
  assert.equal(f.app.overview().requests[0].prefixCacheCommitRejection, "malformed_handle");

  const longConvId = "c".repeat(300);
  mockStaticTurn(f, [contFrame(longConvId), responseFrame("Long conv id reply", { convId: longConvId })]);
  const r4 = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Long conv id" }] });
  assert.equal(r4.status, 200);
  assert.equal(f.app.overview().prefixCache.seeds, 0);
  assert.equal(f.app.overview().requests[0].prefixCacheCommitRejection, "invalid_conv_id");

  mockStaticTurn(f, [contFrame("c_ok_1", "tok_ok_1"), responseFrame("Fine reply", { convId: "c_ok_1", completed: true })]);
  const r5 = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Valid handle turn" }] });
  assert.equal(r5.status, 200);
  assert.equal(r5.headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal(f.app.overview().prefixCache.seeds, 1);
  assert.equal(f.app.overview().requests[0].prefixCacheCommitRejection, undefined);
});

test("commitSeed and lease.commit reject with bounded reasons and never leak handle bytes or ids", () => {
  const seedCache = new ContinuationCache({ maxEntries: 4, maxEntriesPerOwner: 2 });
  const owner = "owner_test_1";
  const guard = seedCache.captureGuard(owner, "acc_1");
  const reasons = [];
  const onReject = (reason) => reasons.push(reason);

  assert.equal(seedCache.commitSeed({ owner, partition: "", accountId: "acc_1", nextPrefixHash: "h1", contBytes: Buffer.alloc(0), convId: "c1", guard, onReject }), false);
  assert.equal(seedCache.commitSeed({ owner, partition: "", accountId: "acc_1", nextPrefixHash: "h1", contBytes: Buffer.alloc(4097), convId: "c1", guard, onReject }), false);
  assert.equal(seedCache.commitSeed({ owner, partition: "", accountId: "acc_1", nextPrefixHash: null, contBytes: Buffer.from("x"), convId: "c1", guard, onReject }), false);
  assert.equal(seedCache.commitSeed({ owner: "", partition: "", accountId: null, nextPrefixHash: "h1", contBytes: Buffer.from("x"), convId: "c1", guard, onReject }), false);
  seedCache.evictByOwner(owner);
  assert.equal(seedCache.commitSeed({ owner, partition: "", accountId: "acc_1", nextPrefixHash: "h1", contBytes: Buffer.from("x"), convId: "c1", guard, onReject }), false);
  assert.deepEqual(reasons, ["no_handle", "handle_too_large", "no_next_hash", "no_identity", "guard_invalid"]);

  const okGuard = seedCache.captureGuard(owner, "acc_1");
  assert.equal(seedCache.commitSeed({ owner, partition: "", accountId: "acc_1", nextPrefixHash: "h1", contBytes: Buffer.from("x"), convId: "c_ok", guard: okGuard, onReject }), true);
  assert.equal(reasons.length, 5);
  assert.equal(seedCache.commitSeed({ owner, partition: "", accountId: "acc_1", nextPrefixHash: "h2", contBytes: Buffer.from("x"), convId: "c_ok2", guard: okGuard, onReject }), true);
  assert.equal(seedCache.commitSeed({ owner, partition: "", accountId: "acc_1", nextPrefixHash: "h3", contBytes: Buffer.from("x"), convId: "c_ok3", guard: okGuard, onReject }), true);
  seedCache.recordCommitRejection("../../../etc/passwd");
  assert.equal(seedCache.snapshot({ enabled: true }).commitRejections, undefined);

  let now = 1_000_000;
  const cache = new ContinuationCache({
    maxEntries: 16,
    maxEntriesPerOwner: 16,
    idleTtlMs: 10_000,
    maxAgeMs: 10_000,
    maxTurnsPerConversation: 8,
    now: () => now,
  });
  const avail = new Set(["acc-1"]);
  let n = 0;
  const seed = () => {
    n++;
    assert.equal(cache.commitSeed({ owner: "k1", partition: "", accountId: "acc-1", nextPrefixHash: `ph${n}`, contBytes: Buffer.from(`b${n}`), convId: `cv${n}`, enabledEpoch: cache.epoch }), true);
    return { hash: `ph${n}`, convId: `cv${n}` };
  };
  const leaseOf = (s) => cache.acquireLease({ owner: "k1", partition: "", prefixHash: s.hash, availableAccountIds: avail });
  const expectReject = (lease, args, reason) => {
    const out = [];
    assert.equal(lease.commit({ onReject: (r) => out.push(r), ...args }), false);
    assert.deepEqual(out, [reason]);
  };

  let s = seed();
  expectReject(leaseOf(s), { nextPrefixHash: "px", nextContBytes: Buffer.from("bx"), nextConvId: "other" }, "conv_mismatch");
  s = seed();
  expectReject(leaseOf(s), { nextPrefixHash: "px", nextContBytes: Buffer.alloc(4097, 1), nextConvId: s.convId }, "handle_too_large");
  s = seed();
  expectReject(leaseOf(s), { nextPrefixHash: "px", nextContBytes: Buffer.from("bx"), nextConvId: "" }, "invalid_conv_id");
  s = seed();
  expectReject(leaseOf(s), { nextPrefixHash: "", nextContBytes: Buffer.from("bx"), nextConvId: s.convId }, "no_next_hash");

  s = seed();
  let lease = leaseOf(s);
  cache.clear();
  expectReject(lease, { nextPrefixHash: "px", nextContBytes: Buffer.from("bx"), nextConvId: s.convId }, "lease_stale");

  s = seed();
  lease = leaseOf(s);
  cache.evictByOwner("k1");
  expectReject(lease, { nextPrefixHash: "px", nextContBytes: Buffer.from("bx"), nextConvId: s.convId }, "lease_stale");

  s = seed();
  lease = leaseOf(s);
  assert.equal(lease.commit({ nextPrefixHash: `ph${n}_next`, nextContBytes: Buffer.from("bx"), nextConvId: s.convId }), true);
  const spare = [];
  assert.equal(lease.commit({ nextPrefixHash: "px", nextContBytes: Buffer.from("bx"), nextConvId: s.convId, onReject: (r) => spare.push(r) }), false);
  assert.deepEqual(spare, []);

  s = seed();
  lease = leaseOf(s);
  now += 20_000;
  expectReject(lease, { nextPrefixHash: "px", nextContBytes: Buffer.from("bx"), nextConvId: s.convId }, "expired");
});

test("multiple 1014 frames: an unusable handle fails closed, and a later valid handle still seeds", async (t) => {
  const f = await setupPrefixCacheFixture(t, { accountCount: 1 });

  mockStaticTurn(f, [
    contFrame("c_multi_a"),
    contFrame("c_multi_a", "H".repeat(5000)),
    responseFrame("Oversized second handle", { convId: "c_multi_a" }),
  ]);
  const oversized = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Two 1014 frames, second oversized" }] });
  assert.equal(oversized.status, 200);
  assert.equal(f.app.overview().prefixCache.seeds, 0);
  assert.equal(f.app.overview().requests[0].prefixCacheCommitRejection, "handle_too_large");

  mockStaticTurn(f, [
    malformedContFrame("tok_no_conv"),
    contFrame("c_multi_b"),
    responseFrame("Good second handle", { convId: "c_multi_b" }),
  ]);
  const recovered = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Two 1014 frames, second valid" }] });
  assert.equal(recovered.status, 200);
  assert.equal(f.app.overview().prefixCache.seeds, 1);
  assert.equal(f.app.overview().requests[0].prefixCacheCommitRejection, undefined);

  mockStaticTurn(f, [
    contFrame("c_multi_c1"),
    malformedContFrame("tok_no_conv_2"),
    contFrame("c_multi_c2"),
    responseFrame("Switched conv", { convId: "c_multi_c2" }),
  ]);
  const switched = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Conversation switch mid-turn" }] });
  assert.equal(switched.status, 200);
  assert.equal(f.app.overview().prefixCache.seeds, 1);
  assert.equal(f.app.overview().requests[0].prefixCacheCommitRejection, "conv_mismatch");
});

test("complete_grace names incomplete, delta-hit rejection surfaces end-to-end, and repeat commit() is a no-op", async (t) => {
  const f = await setupPrefixCacheFixture(t, { accountCount: 1 });
  f.app.provider.postCompleteGraceMs = 20;

  mockStaticTurn(f, [contFrame("c_grace_inc", "tok_grace_1"), responseFrame("Grace reply", { convId: "c_grace_inc", completed: true })], {
    hangAfter: true,
    end: null,
  });
  const graceRes = await sendChat(f, { model: "gemini-neon", messages: [{ role: "user", content: "Grace turn" }] });
  assert.equal(graceRes.status, 200);
  assert.equal(f.app.overview().prefixCache.seeds, 0);
  assert.equal(f.app.overview().requests[0].prefixCacheCommitRejection, "incomplete");
  assert.equal(f.app.overview().requests[0].nativeEvidence.wireEnded, false);
  assert.equal(f.app.overview().prefixCache.commitRejections.incomplete, 1);

  assert.equal(DEFAULT_CONTINUATION_POST_COMPLETE_GRACE_MS, 15_000);
  assert.equal(DEFAULT_MEDIA_CONTINUATION_POST_COMPLETE_GRACE_MS, 15_000);
  assert.equal(resolvePostCompleteGraceMs({ hasImages: true, captureContinuation: true }), 15_000);
  assert.equal(resolvePostCompleteGraceMs({ hasImages: false, captureContinuation: true }), 15_000);
  assert.equal(resolvePostCompleteGraceMs({ hasImages: true, captureContinuation: false }), DEFAULT_POST_COMPLETE_GRACE_MS);
  assert.equal(resolvePostCompleteGraceMs({ hasImages: false, captureContinuation: false }), DEFAULT_POST_COMPLETE_GRACE_MS);
  assert.equal(resolvePostCompleteGraceMs({ configuredGraceMs: DEFAULT_POST_COMPLETE_GRACE_MS, hasExplicitConfig: true, hasImages: false, captureContinuation: true }), DEFAULT_POST_COMPLETE_GRACE_MS);
  assert.equal(resolvePostCompleteGraceMs({ configuredGraceMs: DEFAULT_POST_COMPLETE_GRACE_MS, hasExplicitConfig: true, hasImages: true, captureContinuation: true }), DEFAULT_POST_COMPLETE_GRACE_MS);
  assert.equal(resolvePostCompleteGraceMs({ configuredGraceMs: 20, hasImages: true, captureContinuation: true }), 20);
  assert.equal(resolvePostCompleteGraceMs({ configuredGraceMs: null, hasImages: true, captureContinuation: true }), null);
  assert.equal(resolvePostCompleteGraceMs({ configuredGraceMs: DEFAULT_POST_COMPLETE_GRACE_MS, hasContextOverride: true, hasImages: true, captureContinuation: true }), DEFAULT_POST_COMPLETE_GRACE_MS);
  // Auto-widened 15s continuation grace must NOT widen post_tool_error recovery wait.
  assert.deepEqual(
    selectIdleDeadline({
      verified: true,
      hasText: true,
      hasLiveToolError: false,
      hasClosedToolError: true,
      modelComplete: true,
      modelCompleteAt: 1_000,
      lastTextProgressAt: 1_000,
      postCompleteGraceMs: 15_000,
      postToolErrorCompleteCapMs: 2_000,
      postToolIdleMs: 6_000,
    }, 1_000),
    { kind: "post_tool_error", ms: 2_000 },
  );
  // Auto-widened 15s grace caps to remaining turnDeadlineAt budget (-250ms) floored at base 2s
  // (never shrinking pre-widening deadline behavior) and caps recoverable completed tool errors
  // (streamingTool / requiredToolUnsatisfied) at postToolErrorCompleteCapMs (2s).
  assert.deepEqual(
    selectIdleDeadline({
      verified: true,
      hasText: true,
      modelComplete: true,
      modelCompleteAt: 1_000,
      turnDeadlineAt: 4_000,
      postCompleteAutoWidened: true,
      postCompleteBaseGraceMs: 2_000,
      postCompleteGraceMs: 15_000,
      postToolErrorCompleteCapMs: 2_000,
    }, 1_000),
    { kind: "post_complete", ms: 2_750 },
  );
  assert.deepEqual(
    selectIdleDeadline({
      verified: true,
      hasText: true,
      modelComplete: true,
      modelCompleteAt: 1_000,
      turnDeadlineAt: 1_100,
      postCompleteAutoWidened: true,
      postCompleteBaseGraceMs: 2_000,
      postCompleteGraceMs: 15_000,
      postToolErrorCompleteCapMs: 2_000,
    }, 1_000),
    { kind: "post_complete", ms: 2_000 },
  );
  assert.deepEqual(
    selectIdleDeadline({
      verified: true,
      hasText: true,
      modelComplete: true,
      modelCompleteAt: 1_000,
      turnDeadlineAt: 121_000,
      postCompleteAutoWidened: true,
      postCompleteBaseGraceMs: 2_000,
      postCompleteGraceMs: 15_000,
      postToolErrorCompleteCapMs: 2_000,
    }, 1_000),
    { kind: "post_complete", ms: 15_000 },
  );
  for (const extra of [{ streamingTool: true }, { requiredToolUnsatisfied: true }]) {
    assert.deepEqual(
      selectIdleDeadline({
        verified: true,
        hasText: true,
        modelComplete: true,
        modelCompleteAt: 1_000,
        turnDeadlineAt: 121_000,
        postCompleteAutoWidened: true,
        postCompleteBaseGraceMs: 2_000,
        postCompleteGraceMs: 15_000,
        postToolErrorCompleteCapMs: 2_000,
        ...extra,
      }, 1_000),
      { kind: "post_complete", ms: 2_000 },
    );
  }
  // Short timeoutMs (between 2s and 15s) with captureContinuation must finish cleanly instead of hitting 504.
  const shortBudgetProv = new NativeDirectProvider(
    { getValidAccessToken: async () => "tok" },
    {
      timeoutMs: 2_600,
      openTurn: () => turnFromFrames([contFrame("c_short"), responseFrame("ok", { convId: "c_short", completed: true })], { hangAfter: true, end: null }),
    },
  );
  const shortBudgetRes = await shortBudgetProv.runTurn("a1", { model: "gemini-neon", messages: [{ role: "user", content: "hi" }] }, () => {}, { captureContinuation: true });
  assert.equal(shortBudgetRes.content, "ok");

  // Explicit constructor postCompleteGraceMs: 2000 must stay 2000 (not auto-widened to 15s).
  const explicitProv = new NativeDirectProvider(
    { getValidAccessToken: async () => "tok" },
    {
      postCompleteGraceMs: 2_000,
      openTurn: () => turnFromFrames([contFrame("c_exp"), responseFrame("ok", { convId: "c_exp", completed: true })], { hangAfter: true, end: null }),
    },
  );
  const tStart = Date.now();
  const explicitRes = await explicitProv.runTurn("a1", { model: "gemini-neon", messages: [{ role: "user", content: "hi" }] }, () => {}, { captureContinuation: true });
  const explicitElapsed = Date.now() - tStart;
  assert.equal(explicitRes.content, "ok");
  assert.ok(explicitElapsed >= 1_800 && explicitElapsed < 5_000, `expected explicit 2s grace finish, got ${explicitElapsed}ms`);

  const ledger = "Hit-path rejection padding: " + "P".repeat(4000);
  let turnNum = 0;
  f.app.provider.openTurn = () => {
    const n = ++turnNum;
    return turnFromFrames([
      contFrame("c_hit_rej", n === 1 ? "tok_1" : "H".repeat(5000)),
      responseFrame(`Hit-path reply #${n}`, { convId: "c_hit_rej", completed: true }),
    ]);
  };
  const t1 = await sendChat(f, {
    model: "gemini-neon",
    messages: [{ role: "system", content: ledger }, { role: "user", content: "Turn 1" }],
  });
  assert.equal(t1.status, 200);
  assert.equal(t1.headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal(f.app.overview().prefixCache.seeds, 1);

  const t2 = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "system", content: ledger },
      { role: "user", content: "Turn 1" },
      { role: "assistant", content: "Hit-path reply #1" },
      { role: "user", content: "Turn 2" },
    ],
  });
  assert.equal(t2.status, 200);
  assert.equal(t2.headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal(f.app.overview().requests[0].prefixCacheCommitRejection, "handle_too_large");
  assert.equal(f.app.overview().prefixCache.commitRejections.handle_too_large, 1);

  const cache = new ContinuationCache({ maxEntries: 8, maxEntriesPerOwner: 4 });
  const canonical = { model: "gemini-neon", messages: [{ role: "user", content: "Hello" }] };
  const turn = createContinuationTurn({
    cache,
    enabled: true,
    isEnabled: () => true,
    canonical,
    plan: buildContinuationPlan(canonical),
    owner: "k_repeat",
  });
  await turn.runAttempt({
    accountId: "acc_1",
    dispatch: async () => ({ content: "Hi", calls: [], continuationHandle: { conversationId: "c_rep", bytes: Buffer.from("tok") } }),
  });
  assert.equal(turn.commit({ content: "Hi", calls: [], continuationHandle: { conversationId: "c_rep", bytes: Buffer.from("tok") } }), true);
  assert.equal(turn.commit({ content: "Hi", calls: [], continuationHandle: { conversationId: "c_rep", bytes: Buffer.from("tok") } }), false);
  assert.equal(turn.commitRejection, null);
  assert.equal(cache.snapshot({ enabled: true }).commitRejections, undefined);
});

test("resumable SSE early keepalive headers strip tentative prefix-cache and attempt headers (#48 P2-1)", async (t) => {
  const f = await setupPrefixCacheFixture(t, {
    accountCount: 1,
    allowAutomaticRecovery: true,
    keepaliveHeadersDelayMs: 15,
  });

  mockStaticTurn(f, [responseFrame('{"ok":true}', { convId: "c_ka_1" })], { delayMs: 50 });

  const res = await sendChat(
    f,
    {
      model: "gemini-neon",
      stream: true,
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "Delayed structured SSE" }],
    },
    { "x-session-id": "resumable-keepalive-48" },
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-gemini-keepalive-headers"), "1");
  assert.equal(res.headers.get("x-gemini-prefix-cache"), null);
  assert.equal(res.headers.get("x-gemini-prefix-cache-reason"), null);
  assert.equal(res.headers.get("x-gemini-provider-attempts"), null);
  assert.equal(res.headers.get("x-gemini-failover-count"), null);
  assert.match(await res.text(), /\\"ok\\":true/);
});
