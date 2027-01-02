import test from 'node:test';
import assert from 'node:assert/strict';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { inspectNativeToolReports, VIDEO_TOOL_IDS } from '../native-wire/robin-current.mjs';
import { checkMediaTools } from '../src/gateway/native-media-turn.mjs';
import { NativeDirectProvider } from '../src/native-provider.mjs';
import {
  tailHoldUtf8Bytes,
  streamPublishEndIndex,
  STREAM_TAIL_HOLD_MIN_COMMIT_BYTES,
  STREAM_TAIL_HOLD_SMALL_BYTES,
  STREAM_TAIL_HOLD_MEDIUM_BYTES,
  STREAM_TAIL_HOLD_LARGE_BYTES,
} from '../src/gateway/native-stream-buffer.mjs';
import { resolvePreProgressTimeoutMs } from '../src/gateway/native-idle.mjs';
import { automaticRecoveryKind } from '../src/gateway/automatic-recovery.mjs';
import { AccountPool, classifyFailure } from '../src/gateway/pool.mjs';

const str = (n, s) => m(n, Buffer.from(s, 'utf8'));

function statusReport(fieldNum, toolId, { mutating = null } = {}) {
  const parts = [m(2, str(1, toolId))];
  if (mutating !== null) parts.push(v(4, mutating));
  return m(fieldNum, Buffer.concat(parts));
}

function makeResponseFrame(text, { id = 'resp-1', mode = 3, attribution = 'Used 4 Neon High model', complete = false, thought = null } = {}) {
  const modelParts = [str(1, id)];
  if (text !== null) modelParts.push(m(2, str(1, text)));
  if (thought !== null) modelParts.push(m(12, str(1, thought)));
  const clientParts = [m(1, Buffer.concat(modelParts)), str(30, attribution), v(41, mode), v(42, 2)];
  if (complete) clientParts.push(v(9, 1));
  return m(1003, m(1, Buffer.concat(clientParts)));
}

function makeProvider(openTurn, opts = {}) {
  return new NativeDirectProvider(
    { getValidAccessToken: async () => 'ya29.test-token' },
    { openTurn, uploadImages: async () => [], downloadImages: async () => [], ...opts },
  );
}

// ---------------------------------------------------------------------------
// #98 — Media tool allowlist & single source of truth
// ---------------------------------------------------------------------------

test('#98: media tool reports allow image_generation_tool, provisional music_generation_tool, and video_generation_tool without widening refusals or foreign modes', () => {
  assert.ok(VIDEO_TOOL_IDS.has('video_generation_tool'));

  // image_generation_tool accepted in progress (field 6) and final (field 8) on image_generation
  const imgFields = [
    { number: 6, wire: 2, payload: statusReport(6, 'image_generation_tool').subarray(2) },
  ];
  const imgProgress = inspectNativeToolReports(
    [{ number: 6, wire: 2, payload: Buffer.concat([m(2, str(1, 'image_generation_tool'))]) }],
    'image_generation',
  );
  assert.equal(imgProgress.unexpected, 0);
  assert.equal(imgProgress.events[0].toolId, 'image_generation_tool');

  const imgFinal = inspectNativeToolReports(
    [{ number: 8, wire: 2, payload: Buffer.concat([m(2, str(1, 'image_generation_tool'))]) }],
    'image_generation',
  );
  assert.equal(imgFinal.unexpected, 0);

  // checkMediaTools: image_generation_tool does NOT set requiresImage / markCommitted
  // (so safety refusals still fall through to 422 IMAGE_GENERATION_NO_IMAGE),
  // whereas provisional data_analysis_tool DOES require an image and markCommitted.
  let committed = 0;
  const markCommitted = () => { committed++; };
  const reqFromImageTool = checkMediaTools(
    [{ number: 6, wire: 2, payload: Buffer.concat([m(2, str(1, 'image_generation_tool'))]) }],
    'image_generation',
    markCommitted,
    false,
  );
  assert.equal(reqFromImageTool, false);
  assert.equal(committed, 0);

  const reqFromAnalysis = checkMediaTools(
    [{ number: 6, wire: 2, payload: Buffer.concat([m(2, str(1, 'data_analysis_tool'))]) }],
    'image_generation',
    markCommitted,
    false,
  );
  assert.equal(reqFromAnalysis, true);
  assert.equal(committed, 1);

  // Final data_analysis_tool on image_generation still rejected
  assert.throws(
    () => checkMediaTools(
      [{ number: 8, wire: 2, payload: Buffer.concat([m(2, str(1, 'data_analysis_tool'))]) }],
      'image_generation',
      markCommitted,
      false,
    ),
    err => err?.code === 'UNSUPPORTED_NATIVE_TOOL_REPORT',
  );

  // Foreign mode & mutatingOpStarted=1 still rejected for image_generation_tool
  const foreign = inspectNativeToolReports(
    [{ number: 6, wire: 2, payload: Buffer.concat([m(2, str(1, 'image_generation_tool'))]) }],
    'google',
  );
  assert.equal(foreign.unexpected, 1);
  const mutating = inspectNativeToolReports(
    [{ number: 6, wire: 2, payload: Buffer.concat([m(2, str(1, 'image_generation_tool')), v(4, 1)]) }],
    'image_generation',
  );
  assert.equal(mutating.unexpected, 1);

  // music_generation_tool: accepted on both progress and final (symmetric with music_gen/image_generation_tool)
  const musicProgress = inspectNativeToolReports(
    [{ number: 6, wire: 2, payload: Buffer.concat([m(2, str(1, 'music_generation_tool'))]) }],
    'music_generation',
  );
  assert.equal(musicProgress.unexpected, 0);
  const musicFinalNoAsset = inspectNativeToolReports(
    [{ number: 8, wire: 2, payload: Buffer.concat([m(2, str(1, 'music_generation_tool'))]) }],
    'music_generation',
  );
  assert.equal(musicFinalNoAsset.unexpected, 0);
  const musicForeign = inspectNativeToolReports(
    [{ number: 8, wire: 2, payload: Buffer.concat([m(2, str(1, 'music_generation_tool'))]) }],
    'google',
  );
  assert.equal(musicForeign.unexpected, 1);

  // video_generation_tool accepted on video_generation
  const videoTool = inspectNativeToolReports(
    [{ number: 6, wire: 2, payload: Buffer.concat([m(2, str(1, 'video_generation_tool'))]) }],
    'video_generation',
  );
  assert.equal(videoTool.unexpected, 0);
  assert.ok(imgFields.length === 1);
});

// ---------------------------------------------------------------------------
// #102 — UTF-8 streaming tail holdback
// ---------------------------------------------------------------------------

test('#102: tailHoldUtf8Bytes and streamPublishEndIndex protect CJK, preserve 2048-byte TTFT, and never split surrogate pairs', () => {
  assert.equal(tailHoldUtf8Bytes(2048), 0);
  assert.equal(tailHoldUtf8Bytes(2049), STREAM_TAIL_HOLD_SMALL_BYTES);
  assert.equal(tailHoldUtf8Bytes(8191), STREAM_TAIL_HOLD_SMALL_BYTES);
  assert.equal(tailHoldUtf8Bytes(8192), STREAM_TAIL_HOLD_MEDIUM_BYTES);
  assert.equal(tailHoldUtf8Bytes(24576), STREAM_TAIL_HOLD_LARGE_BYTES);

  // Exact >2048-byte commit boundary for ASCII (satisfies both >=2048 Gateway and >2048 OpenCode)
  assert.equal(streamPublishEndIndex('a'.repeat(2048), 0), 2048);
  assert.equal(streamPublishEndIndex('a'.repeat(2400), 0), STREAM_TAIL_HOLD_MIN_COMMIT_BYTES);
  assert.equal(streamPublishEndIndex('a'.repeat(3000), 0), 3000 - 512);

  // CJK (3 UTF-8 bytes per char): 1000 CJK chars = 3000 UTF-8 bytes -> holds >= 512 UTF-8 bytes
  const cjk1000 = '中'.repeat(1000);
  const cjkEnd = streamPublishEndIndex(cjk1000, 0);
  assert.ok(cjkEnd < cjk1000.length);
  const cjkHeldBytes = Buffer.byteLength(cjk1000.slice(cjkEnd), 'utf8');
  assert.ok(cjkHeldBytes >= 512 && cjkHeldBytes <= 514);

  // Surrogate pair & multi-byte UTF-8 commit boundary: never split surrogates OR drop >=2049 below 2049 bytes
  for (const sample of ['a'.repeat(2047) + '中', 'a'.repeat(2047) + '🚀', 'a'.repeat(2048) + '中', '🚀'.repeat(513)]) {
    const end = streamPublishEndIndex(sample, 0);
    assert.equal(sample.slice(0, end).isWellFormed(), true);
    assert.equal(sample.slice(end).isWellFormed(), true);
    assert.ok(Buffer.byteLength(sample.slice(0, end), 'utf8') >= STREAM_TAIL_HOLD_MIN_COMMIT_BYTES);
  }
  const emojiText = 'a'.repeat(2047) + '🚀'.repeat(400);
  const emojiEnd = streamPublishEndIndex(emojiText, 0);
  assert.equal(emojiText.slice(0, emojiEnd).isWellFormed(), true);
  assert.equal(emojiText.slice(emojiEnd).isWellFormed(), true);

  // Monotonic across 8192-byte hold tier step-up
  const preStep = 'x'.repeat(8190);
  const end1 = streamPublishEndIndex(preStep, 0); // 8190 - 512 = 7678
  const postStep = 'x'.repeat(8200);
  const end2 = streamPublishEndIndex(postStep, end1); // 8200 - 1024 = 7176, clamped to end1
  assert.equal(end2, end1);
});

test('#102: late same-ID tail revision rebases cleanly for both ASCII and CJK, while rejected snapshots never leak held tail', async () => {
  // 1. Late 180-byte revision on a 4 KiB CJK response succeeds cleanly
  const baseCjk = '測'.repeat(1200); // 3600 UTF-8 bytes
  const draftTail = '草稿結尾內容將會被修訂。'.repeat(5); // ~180 UTF-8 bytes
  const finalTail = '最終修訂完成的正確結尾。'.repeat(5);
  const deltas = [];
  let committedBytes = 0;
  const provider = makeProvider(() => ({
    cancel() {},
    events: (async function* () {
      yield { type: 'headers', httpStatus: 200 };
      yield { type: 'frame', bytes: makeResponseFrame(baseCjk + draftTail, { id: 'resp-cjk', complete: false }) };
      yield { type: 'frame', bytes: makeResponseFrame(baseCjk + finalTail, { id: 'resp-cjk', complete: true }) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    })(),
  }));
  const result = await provider.runTurn(
    'acc-1',
    { model: 'gemini-neon', messages: [{ role: 'user', content: 'write cjk' }] },
    ev => {
      if (ev.content) {
        deltas.push(ev.content);
        committedBytes += Buffer.byteLength(ev.content, 'utf8');
      }
    },
    {
      incrementalOutput: true,
      getOutputCommitState: () => ({ publishedBytes: committedBytes, toolCallCount: 0, streamCommitted: committedBytes >= 2048 }),
    },
  );
  assert.equal(result.content, baseCjk + finalTail);
  assert.equal(deltas.join(''), baseCjk + finalTail);

  // 2. Rejected snapshot (revising already-committed prefix) must NOT leak held tail on interrupted flush
  const prefix = 'A'.repeat(2600);
  const heldDraft = 'HELD_UNTRUSTED_TAIL_' + 'B'.repeat(400);
  const leakedDeltas = [];
  let leakedCommitted = 0;
  const failProvider = makeProvider(() => ({
    cancel() {},
    events: (async function* () {
      yield { type: 'headers', httpStatus: 200 };
      yield { type: 'frame', bytes: makeResponseFrame(prefix + heldDraft, { id: 'resp-bad', complete: false }) };
      // Rewrites byte 0 after >2048 bytes committed -> NON_MONOTONIC_NATIVE_RESPONSE
      yield { type: 'frame', bytes: makeResponseFrame('Z' + prefix.slice(1) + heldDraft, { id: 'resp-bad', complete: false }) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    })(),
  }));
  await assert.rejects(
    () => failProvider.runTurn(
      'acc-1',
      { model: 'gemini-neon', messages: [{ role: 'user', content: 'bad revision' }] },
      ev => {
        if (ev.content) {
          leakedDeltas.push(ev.content);
          leakedCommitted += Buffer.byteLength(ev.content, 'utf8');
        }
      },
      {
        incrementalOutput: true,
        getOutputCommitState: () => ({ publishedBytes: leakedCommitted, toolCallCount: 0, streamCommitted: leakedCommitted >= 2048 }),
      },
    ),
    err => err?.code === 'NON_MONOTONIC_NATIVE_RESPONSE',
  );
  assert.equal(leakedDeltas.join('').includes('HELD_UNTRUSTED_TAIL_'), false);

  // 3. Clean mid-stream transport reset DOES release held tail
  const resetDeltas = [];
  let resetCommitted = 0;
  const resetProvider = makeProvider(() => ({
    cancel() {},
    events: (async function* () {
      yield { type: 'headers', httpStatus: 200 };
      yield { type: 'frame', bytes: makeResponseFrame(prefix + 'TAIL_SAVED', { id: 'resp-rst', complete: false }) };
      throw Object.assign(new Error('reset'), { code: 'NATIVE_STREAM_RESET', status: 502 });
    })(),
  }));
  await assert.rejects(
    () => resetProvider.runTurn(
      'acc-1',
      { model: 'gemini-neon', messages: [{ role: 'user', content: 'reset' }] },
      ev => {
        if (ev.content) {
          resetDeltas.push(ev.content);
          resetCommitted += Buffer.byteLength(ev.content, 'utf8');
        }
      },
      {
        incrementalOutput: true,
        getOutputCommitState: () => ({ publishedBytes: resetCommitted, toolCallCount: 0, streamCommitted: resetCommitted >= 2048 }),
      },
    ),
    err => err?.code === 'NATIVE_STREAM_RESET',
  );
  assert.equal(resetDeltas.join(''), prefix + 'TAIL_SAVED');
});

// ---------------------------------------------------------------------------
// #100 — Zero-progress timeout failover (without truncating active thinking)
// ---------------------------------------------------------------------------

test('#100: resolvePreProgressTimeoutMs only caps attempt 0 when retries are enabled and budget >= 20s', () => {
  assert.equal(resolvePreProgressTimeoutMs(180_000, { attempt: 0, allowRetry: true }), 60_000);
  assert.equal(resolvePreProgressTimeoutMs(60_000, { attempt: 0, allowRetry: true }), 30_000);
  assert.equal(resolvePreProgressTimeoutMs(180_000, { attempt: 1, allowRetry: true }), null);
  assert.equal(resolvePreProgressTimeoutMs(180_000, { attempt: 0, allowRetry: false }), null);
  assert.equal(resolvePreProgressTimeoutMs(15_000, { attempt: 0, allowRetry: true }), null);
});

test('#100: pre-progress watchdog fires on silent stall, cancels on thought progress, and fails over cleanly in AccountPool', async () => {
  // 1. Silent stall after headers -> 504 NATIVE_TURN_TIMEOUT with hadGenerationProgress=false -> automaticRecoveryKind='transport'
  const silentProvider = makeProvider(() => ({
    cancel() {},
    events: (async function* () {
      yield { type: 'headers', httpStatus: 200 };
      await new Promise(() => {});
    })(),
  }), { timeoutMs: 2_000 });
  let stallErr = null;
  try {
    await silentProvider.runTurn(
      'acc-1',
      { model: 'gemini-neon', messages: [{ role: 'user', content: 'stall' }] },
      () => {},
      { incrementalOutput: true, preProgressTimeoutMs: 40 },
    );
  } catch (err) {
    stallErr = err;
  }
  assert.equal(stallErr?.code, 'NATIVE_TURN_TIMEOUT');
  assert.equal(stallErr?.status, 504);
  assert.equal(stallErr?.hadGenerationProgress, false);
  assert.equal(stallErr?.requestDeadlineExceeded, undefined);
  assert.equal(classifyFailure(stallErr), 'transient');
  assert.equal(automaticRecoveryKind(stallErr, 'gemini-neon'), 'transport');

  // 2. Thinking progress disarms pre-progress watchdog -> long turn (> preProgressTimeoutMs) succeeds!
  const thinkingProvider = makeProvider(() => ({
    cancel() {},
    events: (async function* () {
      yield { type: 'headers', httpStatus: 200 };
      yield { type: 'frame', bytes: makeResponseFrame(null, { id: 'resp-think', thought: 'Thinking deeply...', complete: false }) };
      await new Promise(r => setTimeout(r, 90));
      yield { type: 'frame', bytes: makeResponseFrame('Finished after thinking.', { id: 'resp-think', complete: true }) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    })(),
  }), { timeoutMs: 2_000 });
  const thinkRes = await thinkingProvider.runTurn(
    'acc-1',
    { model: 'gemini-neon', messages: [{ role: 'user', content: 'deep think' }] },
    () => {},
    { incrementalOutput: true, preProgressTimeoutMs: 40 },
  );
  assert.equal(thinkRes.content, 'Finished after thinking.');

  // 3. Timeout AFTER progress arrived is NOT retried as zero-progress transport timeout
  const postProgressTimeout = Object.assign(new Error('NATIVE_TURN_TIMEOUT'), {
    code: 'NATIVE_TURN_TIMEOUT',
    status: 504,
    hadGenerationProgress: true,
    nativeEvidence: { phase: 'read', upstreamHttpStatus: 200, grpcStatus: null, nativeThoughtBytes: 64 },
  });
  assert.equal(classifyFailure(postProgressTimeout), 'other');
  assert.equal(automaticRecoveryKind(postProgressTimeout, 'gemini-neon'), null);

  // 4. REQUEST_DEADLINE and full turnDeadlineExceeded timeouts are NOT retried
  const deadlineTimeout = Object.assign(new Error('NATIVE_TURN_TIMEOUT'), {
    code: 'NATIVE_TURN_TIMEOUT',
    status: 504,
    hadGenerationProgress: false,
    requestDeadlineExceeded: true,
    nativeEvidence: { phase: 'open', upstreamHttpStatus: null, grpcStatus: null },
  });
  assert.equal(classifyFailure(deadlineTimeout), 'other');
  assert.equal(automaticRecoveryKind(deadlineTimeout, 'gemini-neon'), null);

  // Full timeoutMs expiry (e.g. standalone Pi without preProgressTimeoutMs) must not double wait time
  const fullTimeoutProvider = makeProvider(() => ({
    cancel() {},
    events: (async function* () { await new Promise(() => {}); })(),
  }), { timeoutMs: 35 });
  let fullTimeoutErr = null;
  try {
    await fullTimeoutProvider.runTurn('acc-1', { model: 'gemini-neon', messages: [{ role: 'user', content: 'full timeout' }] }, () => {});
  } catch (err) {
    fullTimeoutErr = err;
  }
  assert.equal(fullTimeoutErr?.code, 'NATIVE_TURN_TIMEOUT');
  assert.equal(fullTimeoutErr?.turnDeadlineExceeded, true);
  assert.equal(classifyFailure(fullTimeoutErr), 'other');
  assert.equal(automaticRecoveryKind(fullTimeoutErr, 'gemini-neon'), null);

  // 5. Multi-account AccountPool fails over on zero-progress timeout (and stops when deadline headroom is gone)
  const accounts = {
    list: () => [
      { id: 'acc-a', enabled: true, status: 'ready' },
      { id: 'acc-b', enabled: true, status: 'ready' },
    ],
  };
  const pool = new AccountPool(accounts, {
    allowFailover: true,
    allowAutomaticRecovery: true,
    sameAccountRetryDelayMs: 0,
  });
  const seen = [];
  const out = await pool.run(
    { owner: 'owner-1', model: 'gemini-neon', deadlineAt: Date.now() + 60_000 },
    async (accId, ctx) => {
      seen.push({ accId, attempt: ctx.attempt });
      if (ctx.attempt === 0) throw stallErr;
      return { content: 'ok from backup' };
    },
  );
  assert.equal(seen.length, 2);
  assert.equal(seen[0].attempt, 0);
  assert.equal(seen[1].attempt, 1);
  assert.notEqual(seen[0].accId, seen[1].accId);
  assert.equal(out.result.content, 'ok from backup');

  // Insufficient remaining deadline headroom stops retry cleanly
  let nowMs = 100_000;
  const tightPool = new AccountPool(accounts, {
    now: () => nowMs,
    allowFailover: true,
    allowAutomaticRecovery: true,
    sameAccountRetryDelayMs: 0,
  });
  let attempts = 0;
  await assert.rejects(
    () => tightPool.run(
      { owner: 'owner-1', model: 'gemini-neon', deadlineAt: nowMs + 60_000 },
      async () => {
        attempts++;
        nowMs += 58_000; // only 2s left (< 5s headroom)
        throw stallErr;
      },
    ),
    err => err?.code === 'NATIVE_TURN_TIMEOUT',
  );
  assert.equal(attempts, 1);
});
