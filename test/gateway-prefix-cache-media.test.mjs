import test from "node:test";
import assert from "node:assert/strict";
import {
  buildContinuationPlan,
  isMediaPart,
  messageHasMedia,
} from "../src/gateway/continuation-cache.mjs";
import {
  contFrame,
  responseFrame,
  sendChat,
  setupPrefixCacheFixture,
  turnFromFrames,
} from "./helpers/prefix-cache-helpers.mjs";

test("buildContinuationPlan media-prefix helpers and deterministic sha256 hashing across media modalities", () => {
  for (const type of ["image_url", "input_image", "input_audio", "video_url", "file", "input_file"]) {
    assert.equal(isMediaPart({ type }), true);
  }
  assert.equal(isMediaPart({ type: "text", text: "hi" }), false);
  assert.equal(isMediaPart({ type: "input_text", text: "hi" }), false);
  assert.equal(isMediaPart(null), false);

  assert.equal(messageHasMedia({ role: "user", content: "plain" }), false);
  assert.equal(messageHasMedia({ role: "user", content: [{ type: "text", text: "hi" }] }), false);
  assert.equal(messageHasMedia({ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }), true);
  assert.equal(messageHasMedia({ role: "user", content: [{ type: "input_file", file_data: "data:application/pdf;base64,JVBERi0=" }] }), true);

  const pA = buildContinuationPlan({
    model: "gemini-neon",
    messages: [
      { role: "user", content: [{ type: "text", text: "Describe" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "auto" } }] },
      { role: "assistant", content: "A square." },
      { role: "user", content: "What color?" },
    ],
  });
  assert.equal(pA.eligible, true);
  assert.equal(pA.bypassReason, null);
  assert.equal(pA.canHit, true);
  assert.equal(pA.canSeed, true);
  assert.equal(pA.deltaMessages.length, 1);
  assert.ok(pA.deltaMessages[0].content.includes("What color?"));

  const pB = buildContinuationPlan({
    model: "gemini-neon",
    messages: [
      { role: "user", content: [{ type: "text", text: "Describe" }, { type: "image_url", image_url: { url: "data:image/png;base64,BBBB", detail: "auto" } }] },
      { role: "assistant", content: "A square." },
      { role: "user", content: "What color?" },
    ],
  });
  assert.equal(pB.canHit, true);
  assert.notEqual(pB.prefixHash, pA.prefixHash);

  const pA2 = buildContinuationPlan({
    model: "gemini-neon",
    messages: [
      { role: "user", content: [{ text: "Describe", type: "input_text" }, { image_url: { detail: "auto", url: "data:image/png;base64,AAAA" }, type: "image_url" }] },
      { role: "assistant", content: "A square." },
      { role: "user", content: "What color?" },
    ],
  });
  assert.equal(pA2.prefixHash, pA.prefixHash);

  const pDeltaMedia = buildContinuationPlan({
    model: "gemini-neon",
    messages: [
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
      { role: "assistant", content: "A square." },
      { role: "user", content: [{ type: "text", text: "Compare with this" }, { type: "file", file: { file_data: "data:application/pdf;base64,JVBERi0=" } }] },
    ],
  });
  assert.equal(pDeltaMedia.eligible, true);
  assert.equal(pDeltaMedia.bypassReason, null);
  assert.equal(pDeltaMedia.canHit, false);
  assert.equal(pDeltaMedia.canSeed, true);
  assert.equal(pDeltaMedia.prefixHash, null);
  assert.equal(pDeltaMedia.deltaMessages, null);
});

test("media-prefix 1014 continuation caching: image seed -> text delta hit (zero upload) -> changed image miss -> delta image re-seed -> text hit -> stale-handle fallback with full image replay", async (t) => {
  const PNG_A = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const PNG_B = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
  const GIF_C = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  const REMOTE_PNG_URL = "https://images.example.com/pic.png";
  const GIF_C_BYTES = Buffer.from(GIF_C.split(",")[1], "base64");

  let downloadCalls = 0;
  const f = await setupPrefixCacheFixture(t, {
    accountCount: 1,
    downloadImages: async (images) => {
      downloadCalls++;
      return images.map((img) => (img.url ? { kind: "image", mimeType: "image/gif", data: GIF_C_BYTES, width: 1, height: 1 } : img));
    },
  });
  f.store.updateSettings({ allowRemoteImages: true });

  let uploadCalls = 0;
  f.app.provider.uploadImages = async (_token, images) => {
    uploadCalls++;
    return images.map((img, i) => ({ mimeType: img.mimeType, blobId: `blob_${uploadCalls}_${i}` }));
  };

  const calls = [];
  let forceStaleOnce = false;
  f.app.provider.openTurn = (_token, opts) => {
    const idx = calls.length + 1;
    const isHitAttempt = Buffer.isBuffer(opts.continuation);
    calls.push({
      hasContinuation: isHitAttempt,
      imageCount: opts.images?.length ?? 0,
      wireText: opts.messages[0].content,
    });
    if (forceStaleOnce && isHitAttempt) {
      forceStaleOnce = false;
      return turnFromFrames([], { end: { httpStatus: 412, grpcStatus: 9 } });
    }
    const cid = isHitAttempt
      ? (opts.continuation.toString("utf8").match(/c_media_\d+/)?.[0] ?? "c_media_1")
      : `c_media_${idx}`;
    return turnFromFrames([contFrame(cid, `tok_m_${idx}`), responseFrame(`Media reply #${idx}`, { convId: cid })]);
  };

  const sysBrief = "Multimodal system brief: " + "M".repeat(2500);
  const r1 = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "system", content: sysBrief },
      { role: "user", content: [{ type: "text", text: "Inspect image A" }, { type: "image_url", image_url: { url: PNG_A } }] },
    ],
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal(uploadCalls, 1);
  assert.equal(calls[0].hasContinuation, false);
  assert.equal(calls[0].imageCount, 1);
  assert.ok(calls[0].wireText.includes(sysBrief));

  const r2 = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "system", content: sysBrief },
      { role: "user", content: [{ type: "text", text: "Inspect image A" }, { type: "image_url", image_url: { url: PNG_A } }] },
      { role: "assistant", content: "Media reply #1" },
      { role: "user", content: "Follow-up text question" },
    ],
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal(uploadCalls, 1, "text delta hit after media prefix must NOT re-upload historical images");
  assert.equal(calls[1].hasContinuation, true);
  assert.equal(calls[1].imageCount, 0);
  assert.ok(!calls[1].wireText.includes(sysBrief), "delta wire prompt must not replay system prefix");
  assert.ok(calls[1].wireText.includes("Follow-up text question"));
  assert.equal(f.app.overview().requests[0].continued, true);

  const rMiss = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "system", content: sysBrief },
      { role: "user", content: [{ type: "text", text: "Inspect image A" }, { type: "image_url", image_url: { url: PNG_B } }] },
      { role: "assistant", content: "Media reply #1" },
      { role: "user", content: "Follow-up text question" },
    ],
  });
  assert.equal(rMiss.status, 200);
  assert.equal(rMiss.headers.get("x-gemini-prefix-cache"), "miss");
  assert.equal(uploadCalls, 2);
  assert.equal(calls[2].hasContinuation, false);
  assert.equal(calls[2].imageCount, 1);

  const r3 = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "system", content: sysBrief },
      { role: "user", content: [{ type: "text", text: "Inspect image A" }, { type: "image_url", image_url: { url: PNG_A } }] },
      { role: "assistant", content: "Media reply #1" },
      { role: "user", content: "Follow-up text question" },
      { role: "assistant", content: "Media reply #2" },
      { role: "user", content: [{ type: "text", text: "Now compare with image C" }, { type: "image_url", image_url: { url: GIF_C } }] },
    ],
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal(uploadCalls, 3);
  assert.equal(calls[3].hasContinuation, false);
  assert.equal(calls[3].imageCount, 2);

  const r4 = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "system", content: sysBrief },
      { role: "user", content: [{ type: "text", text: "Inspect image A" }, { type: "image_url", image_url: { url: PNG_A } }] },
      { role: "assistant", content: "Media reply #1" },
      { role: "user", content: "Follow-up text question" },
      { role: "assistant", content: "Media reply #2" },
      { role: "user", content: [{ type: "text", text: "Now compare with image C" }, { type: "image_url", image_url: { url: GIF_C } }] },
      { role: "assistant", content: "Media reply #4" },
      { role: "user", content: "Summarize both" },
    ],
  });
  assert.equal(r4.status, 200);
  assert.equal(r4.headers.get("x-gemini-prefix-cache"), "hit");
  assert.equal(uploadCalls, 3, "Turn 4 hit must not re-upload PNG_A or GIF_C");
  assert.equal(calls[4].hasContinuation, true);
  assert.equal(calls[4].imageCount, 0);
  assert.ok(calls[4].wireText.includes("Summarize both"));
  assert.equal(f.app.overview().requests[0].continued, true);

  const rRemoteSeed = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "system", content: sysBrief },
      { role: "user", content: [{ type: "text", text: "Remote image" }, { type: "image_url", image_url: { url: REMOTE_PNG_URL } }] },
    ],
  });
  assert.equal(rRemoteSeed.status, 200);
  assert.equal(rRemoteSeed.headers.get("x-gemini-prefix-cache"), "seed");
  assert.equal(downloadCalls, 1);
  assert.equal(calls[5].hasContinuation, false);
  assert.equal(calls[5].imageCount, 1);

  f.app.provider.blobCache?.clear();
  const uploadsBeforeFallback = uploadCalls;
  forceStaleOnce = true;
  const rFallback = await sendChat(f, {
    model: "gemini-neon",
    messages: [
      { role: "system", content: sysBrief },
      { role: "user", content: [{ type: "text", text: "Remote image" }, { type: "image_url", image_url: { url: REMOTE_PNG_URL } }] },
      { role: "assistant", content: "Media reply #6" },
      { role: "user", content: "Trigger stale fallback" },
    ],
  });
  assert.equal(rFallback.status, 200);
  assert.equal(rFallback.headers.get("x-gemini-prefix-cache"), "fallback");
  assert.equal(calls[6].hasContinuation, true);
  assert.equal(calls[6].imageCount, 0);
  assert.equal(calls[7].hasContinuation, false);
  assert.equal(calls[7].imageCount, 1);
  assert.ok(calls[7].wireText.includes(sysBrief), "fallback must replay full prompt");
  assert.equal(downloadCalls, 2, "stale fallback must download remote image for full replay");
  assert.equal(uploadCalls, uploadsBeforeFallback + 1, "stale fallback must upload image for full replay");
});
