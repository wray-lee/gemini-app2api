import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { decodeConversationTurnVideosDetailed } from '../native-wire/robin-video.mjs';
import { normalizeGeminiGenerateVideoArgs } from '../src/gateway/mcp-core.mjs';
import { createMcpFeatureSettingsStore } from '../extensions/mcp/settings.js';
import {
  TINY_PNG,
  TINY_GIF,
  makeValidMp4Bytes,
  makeFakeTurn,
  makeVideoProcessQueryFrame,
  makeGetConversationTurnPayload,
  makeTempDir,
  installIsolatedMediaHome,
  isolatedEnvFor,
  makeMockAuthManager,
  createIsolatedMcpHandlers,
  runCliCapture,
} from './helpers/native-media-helpers.mjs';

installIsolatedMediaHome();

test('standalone MCP gemini_generate_video and gemini-app video CLI save create-only files, thumbnails, raw stdout, and honor video feature toggle', async (t) => {
  const tmpDir = makeTempDir(t, 'mcp-cli-video-');
  const env = isolatedEnvFor(tmpDir);
  const mp4 = makeValidMp4Bytes();
  const settingsStore = createMcpFeatureSettingsStore({
    settingsPath: path.join(tmpDir, 'settings.json'),
    profile: 'antigravity',
  });
  const authManager = makeMockAuthManager({ access: 'tok-standalone', subscriptionTier: 'plus' });

  // MCP argument normalization checks
  assert.throws(() => normalizeGeminiGenerateVideoArgs({ prompt: 'ok', model: 'veo' }), { code: 'INVALID_ARGUMENTS' });
  const mcpNorm = normalizeGeminiGenerateVideoArgs({ prompt: 'ok', model: 'veo-3', aspect_ratio: 'landscape' }, { allowModel: true });
  assert.equal(mcpNorm.model, 'veo-3');
  assert.equal(mcpNorm.aspectRatio, '16:9');
  assert.throws(() => normalizeGeminiGenerateVideoArgs({ prompt: 'ok', output_path: '/tmp/a.mp4' }, { allowOutputPath: false }), { code: 'OUTPUT_PATH_DISABLED' });
  assert.throws(() => normalizeGeminiGenerateVideoArgs({ prompt: 'ok', include_thumbnail: false, thumbnail_output_path: '/tmp/t.jpg' }, { allowOutputPath: true }), { code: 'INVALID_ARGUMENTS' });

  let seenAspect = null;
  const handlers = createIsolatedMcpHandlers(t, tmpDir, {
    authManager,
    featureSettings: settingsStore,
    defaultVideoOutputDir: tmpDir,
    videoPollIntervalMs: 1,
    openTurn: (_tok, opts) => { seenAspect = opts.videoAspectRatio; return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'pending' })]); },
    pollVideoTurn: async () => decodeConversationTurnVideosDetailed(makeGetConversationTurnPayload({ mode: 'available' })),
    deleteConversation: async () => ({ ok: true }),
    downloadGeneratedVideo: async () => ({ data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' }),
    downloadGeneratedImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
  });

  // 1. Standalone MCP saves MP4 + thumbnail create-only and refuses overwrites/collisions
  const outMp4 = path.join(tmpDir, 'clip.mp4');
  const outThumb = path.join(tmpDir, 'thumb.png');
  const mcpRes = await handlers.callTool('gemini_generate_video', {
    prompt: 'Sunset beach',
    aspect_ratio: '9:16',
    output_path: outMp4,
    thumbnail_output_path: outThumb,
  });
  assert.notEqual(mcpRes.isError, true, mcpRes.content?.[0]?.text);
  assert.equal(seenAspect, '9:16');
  assert.equal(fs.readFileSync(outMp4).equals(mp4), true);
  assert.equal(fs.readFileSync(outThumb).equals(TINY_PNG), true);
  assert.equal(mcpRes._meta.path, outMp4);
  assert.equal(mcpRes._meta.thumbnailPath, outThumb);

  assert.equal((await handlers.callTool('gemini_generate_video', { prompt: 'Dup', output_path: outMp4 })).isError, true);
  assert.equal((await handlers.callTool('gemini_generate_video', {
    prompt: 'Same',
    output_path: path.join(tmpDir, 'same.mp4'),
    thumbnail_output_path: path.join(tmpDir, 'same.mp4'),
  })).isError, true);

  // Thumbnail save race failure warns without dropping primary MP4
  const raceMp4 = path.join(tmpDir, 'race.mp4');
  const raceThumb = path.join(tmpDir, 'race-thumb.png');
  const raceHandlers = createIsolatedMcpHandlers(t, tmpDir, {
    authManager,
    defaultVideoOutputDir: tmpDir,
    videoPollIntervalMs: 1,
    openTurn: () => makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'available' })]),
    deleteConversation: async () => ({ ok: true }),
    downloadGeneratedVideo: async () => { fs.writeFileSync(raceThumb, 'existing'); return { data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' }; },
    downloadGeneratedImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
  });
  const raceRes = await raceHandlers.callTool('gemini_generate_video', {
    prompt: 'Keep primary on thumb race',
    output_path: raceMp4,
    thumbnail_output_path: raceThumb,
  });
  assert.notEqual(raceRes.isError, true, raceRes.content?.[0]?.text);
  assert.equal(fs.readFileSync(raceMp4).equals(mp4), true);
  assert.match(raceRes._meta.thumbnailWarning || '', /already exists|thumbnail/i);

  // 2. Feature toggle disables gemini_generate_video and hides it from tools/list
  settingsStore.setFeature('video', false);
  assert.equal(handlers.getTools().some((x) => x.name === 'gemini_generate_video'), false);
  const disRes = await handlers.callTool('gemini_generate_video', { prompt: 'Blocked' });
  assert.equal(disRes.isError, true);
  assert.match(disRes.content[0].text, /FEATURE_DISABLED/);
  settingsStore.setFeature('video', true);
  assert.equal(handlers.getTools().some((x) => x.name === 'gemini_generate_video'), true);

  // 3. CLI `gemini-app video` with -a portrait, --thumbnail, --json, -o -, and usage guards
  const cliOut = path.join(tmpDir, 'cli.mp4');
  const cliThumb = path.join(tmpDir, 'cli-thumb.png');
  const c1 = await runCliCapture(['video', '-a', 'portrait', '-o', cliOut, '--thumbnail', cliThumb, '--json', 'City lights timelapse'], { cwd: tmpDir, authManager, toolHandlers: handlers, env });
  assert.equal(c1.code, 0, c1.stderr);
  const meta1 = JSON.parse(c1.stdoutText);
  assert.equal(meta1.ok, true);
  assert.equal(meta1.path, cliOut);
  assert.equal(meta1.thumbnailPath, cliThumb);
  assert.equal(meta1.aspectRatio, '9:16');
  assert.equal(meta1.width, 1280);
  assert.equal(meta1.height, 720);
  assert.equal(meta1.durationMs, 10033);
  assert.equal(fs.readFileSync(cliOut).equals(mp4), true);
  assert.equal(fs.readFileSync(cliThumb).equals(TINY_PNG), true);

  const cRaw = await runCliCapture(['video', '-o', '-'], { cwd: tmpDir, stdinText: 'Piped video prompt', authManager, toolHandlers: handlers, env });
  assert.equal(cRaw.code, 0, cRaw.stderr);
  assert.equal(cRaw.stdout.equals(mp4), true);

  for (const [argv, opts] of [
    [['video', '-o', '-', '--json', 'x'], {}],
    [['video', '-o', '-', 'x'], { stdoutIsTTY: true }],
    [['video', '-a', '4:3', 'x'], {}],
    [['video'], {}],
  ]) {
    assert.equal((await runCliCapture(argv, { cwd: tmpDir, authManager, toolHandlers: handlers, env, ...opts })).code, 2);
  }
});

test('Standalone MCP & CLI preserve retryable: false + generationCommitted: true on committed errors, I2V -r, and --format gif', async (t) => {
  const tmpDir = makeTempDir(t, 'mcp-cli-video-ext-');
  const env = isolatedEnvFor(tmpDir);
  const mp4 = makeValidMp4Bytes();
  const authManager = makeMockAuthManager({ access: 'tok-1', subscriptionTier: 'pro', subscriptionRpc: 'GetUserStatus' });

  // 1. Committed error parity
  const failHandlers = createIsolatedMcpHandlers(t, tmpDir, {
    authManager,
    videoPollIntervalMs: 1,
    openTurn: () => makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'available' })]),
    downloadGeneratedVideo: async () => {
      throw Object.assign(new Error('download boom'), { code: 'GENERATED_VIDEO_DOWNLOAD_FAILED', status: 502, generationCommitted: true });
    },
    deleteConversation: async () => ({ ok: true }),
  });
  const mcpCommittedErr = await failHandlers.callTool('gemini_generate_video', { prompt: 'Committed err' });
  assert.equal(mcpCommittedErr.isError, true);
  assert.equal(mcpCommittedErr._meta?.retryable, false);
  assert.equal(mcpCommittedErr._meta?.generationCommitted, true);

  const cErr = await runCliCapture(['video', '--json', 'Committed CLI err'], { cwd: tmpDir, stdinIsTTY: true, authManager, toolHandlers: failHandlers, env });
  assert.equal(cErr.code, 1);
  const cliErrJson = JSON.parse(cErr.stderr);
  assert.equal(cliErrJson.ok, false);
  assert.equal(cliErrJson.retryable, false);
  assert.equal(cliErrJson.generationCommitted, true);

  // 2. CLI -r local image files (up to 5) + --reference-video local MP4 + -m omni-1.2
  const refPath = path.join(tmpDir, 'first-frame.png');
  const refVidPath = path.join(tmpDir, 'ref-clip.mp4');
  fs.writeFileSync(refPath, TINY_PNG);
  fs.writeFileSync(refVidPath, mp4);
  const outPath = path.join(tmpDir, 'out-i2v.mp4');
  const cliUploadedMimes = [];
  const i2vHandlers = createIsolatedMcpHandlers(t, tmpDir, {
    authManager,
    defaultVideoOutputDir: tmpDir,
    uploadImages: async (_tok, imgs) => { cliUploadedMimes.push(imgs.map((i) => i.mimeType)); return imgs.map((img, i) => ({ blobId: `cli-ref-${i}`, mimeType: img.mimeType })); },
    openTurn: (_tok, opts) => { assert.ok(opts.images?.length >= 1); return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'available' })]); },
    downloadGeneratedVideo: async () => ({ data: mp4, mimeType: 'video/mp4', filename: 'cli-i2v.mp4' }),
    deleteConversation: async () => ({ ok: true }),
  });
  const cI2v = await runCliCapture(
    ['video', '-m', 'omni-1.2', '-r', refPath, '-r', refPath, '-r', refPath, '-r', refPath, '-r', refPath, '--reference-video', refVidPath, '-o', outPath, '--json', 'Pan right smoothly'],
    { cwd: tmpDir, stdinIsTTY: true, authManager, toolHandlers: i2vHandlers, env },
  );
  assert.equal(cI2v.code, 0);
  assert.equal(cliUploadedMimes[0].length, 6);
  assert.equal(cliUploadedMimes[0][5], 'video/mp4');
  assert.equal(JSON.parse(cI2v.stdoutText).model, 'omni-1.2');
  assert.equal(fs.existsSync(outPath), true);

  const mcpLocalVid = await i2vHandlers.callTool('gemini_generate_video', {
    prompt: 'Standalone MCP with local ref video',
    images: [{ path: refPath }],
    videos: [{ path: refVidPath }],
  });
  assert.equal(mcpLocalVid.isError, undefined);
  assert.deepEqual(cliUploadedMimes[1], ['image/png', 'video/mp4']);

  // 3. Standalone MCP & CLI --format gif
  const gifImageBlock = m(21, m(1, Buffer.concat([
    m(2, Buffer.from('https://lh3.googleusercontent.com/gg/AHlF8ZfTUPe-nYz3C04WCbkwQ9jHAg3GHUFttNigGjD975NzzS7OPsEnC=s0')),
    m(8, Buffer.concat([m(3, Buffer.from('animated_image.gif')), m(12, Buffer.from('image/gif'))])),
    m(14, Buffer.concat([v(1, 640), v(2, 360)])),
  ])));
  const decoded21 = decodeConversationTurnVideosDetailed(m(1, m(4, m(1, m(5, m(1, gifImageBlock))))));
  const gifHandlers = createIsolatedMcpHandlers(t, tmpDir, {
    authManager,
    defaultVideoOutputDir: tmpDir,
    videoPollIntervalMs: 0,
    openTurn: (_tok, opts) => { assert.equal(opts.videoFormat, 'gif'); return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'pending' })]); },
    pollVideoTurn: async () => decoded21,
    downloadGeneratedImage: async () => ({ data: TINY_GIF, mimeType: 'image/gif', width: 640, height: 360 }),
    deleteConversation: async () => ({ ok: true }),
  });
  const mcpGif = await gifHandlers.callTool('gemini_generate_video', { prompt: 'Standalone GIF', format: 'gif' });
  assert.equal(mcpGif.isError, undefined);
  assert.equal(mcpGif._meta?.format, 'gif');
  assert.equal(mcpGif._meta?.mimeType, 'image/gif');
  assert.ok(mcpGif._meta?.path?.endsWith('.gif'));
  assert.equal(mcpGif.content.some((c) => c.type === 'image' && c.mimeType === 'image/gif'), true);

  const cliGifOut = path.join(tmpDir, 'dragon.gif');
  const cGif = await runCliCapture(['video', '--format', 'gif', '-a', '9:16', '-o', cliGifOut, '--json', 'Dragon loop'], { cwd: tmpDir, stdinIsTTY: true, authManager, toolHandlers: gifHandlers, env });
  assert.equal(cGif.code, 0);
  const cliGifJson = JSON.parse(cGif.stdoutText);
  assert.equal(cliGifJson.format, 'gif');
  assert.equal(cliGifJson.mimeType, 'image/gif');
  assert.equal(cliGifJson.path, cliGifOut);
  assert.deepEqual(fs.readFileSync(cliGifOut), TINY_GIF);
});
