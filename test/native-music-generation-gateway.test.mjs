import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import {
  MAX_HTTP_MCP_INLINE_MUSIC_BYTES,
  MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES,
} from '../src/gateway/native-music-generation.mjs';
import { createMcpFeatureSettingsStore } from '../extensions/mcp/settings.js';
import {
  TINY_PNG,
  VALID_COVER_URL,
  makeValidMp3Bytes,
  makeValidMp4Bytes,
  s,
  makeFakeTurn,
  makeMusicResponseFrame,
  makeTempDir,
  installIsolatedMediaHome,
  isolatedEnvFor,
  makeMockAuthManager,
  createIsolatedMcpHandlers,
  setupMediaGateway,
  runCliCapture,
} from './helpers/native-media-helpers.mjs';

installIsolatedMediaHome();

test('Gateway POST /v1/music/generations, POST /mcp gemini_generate_music, and committed X-Should-Retry: false', async (t) => {
  const mp3 = makeValidMp3Bytes();
  const mp4 = makeValidMp4Bytes(64, 0x11);
  let openCount = 0;
  let forceDownloadFail = false;
  let forceHugeMp3 = false;

  const { postJson, callMcp } = await setupMediaGateway(t, {
    prefix: 'gw-music-test-',
    settings: { maxPromptBytes: 256 },
    accountList: [
      { id: 'acc-1', enabled: true, status: 'ready', subscription: { tier: 'plus', rpc: 'GetUserStatus' } },
      { id: 'acc-2', enabled: true, status: 'ready', subscription: { tier: 'plus', rpc: 'GetUserStatus' } },
    ],
    openTurn: (_token, opts) => {
      openCount++;
      assert.equal(opts.nativeToolMode, 'music_generation');
      assert.equal(opts.temporaryChat, true);
      return makeFakeTurn([makeMusicResponseFrame()]);
    },
    downloadGeneratedMusic: async (_url, _tok, { format }) => {
      if (forceDownloadFail) throw Object.assign(new Error('download boom'), { code: 'GENERATED_MUSIC_DOWNLOAD_FAILED', status: 502, generationCommitted: true });
      if (forceHugeMp3) return { data: Buffer.alloc(MAX_HTTP_MCP_INLINE_MUSIC_BYTES + 16), format: 'mp3', mimeType: 'audio/mpeg' };
      return format === 'mp4'
        ? { data: mp4, format: 'mp4', mimeType: 'video/mp4' }
        : { data: mp3, format: 'mp3', mimeType: 'audio/mpeg' };
    },
    downloadGeneratedImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
  });

  const rTooBig = await postJson('/v1/music/generations', { prompt: 'a'.repeat(300) });
  assert.equal(rTooBig.status, 413);
  assert.equal(rTooBig.headers.get('x-should-retry'), 'false');

  const r1 = await postJson('/v1/music/generations', { prompt: 'Synthwave sunset', format: 'mp3', include_cover: true });
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.model, 'lyria');
  assert.equal(j1.attribution, 'Used Lyria 3.5 model');
  assert.equal(j1.data[0].format, 'mp3');
  assert.equal(j1.data[0].mime_type, 'audio/mpeg');
  assert.equal(j1.data[0].filename, 'cruising_into_july.mp3');
  assert.equal(j1.data[0].duration_ms, 88533);
  assert.equal(Buffer.from(j1.data[0].b64_json, 'base64').equals(mp3), true);
  assert.equal(Buffer.from(j1.data[0].cover_b64_json, 'base64').equals(TINY_PNG), true);

  openCount = 0;
  forceDownloadFail = true;
  const rFail = await postJson('/v1/music/generations', { prompt: 'No double burn' });
  forceDownloadFail = false;
  assert.equal(rFail.status, 502);
  assert.equal(rFail.headers.get('x-should-retry'), 'false');
  assert.equal(openCount, 1);

  const mcpBadPath = await callMcp(1, 'gemini_generate_music', { prompt: 'x', output_path: '/tmp/nope.mp3' });
  assert.equal(mcpBadPath.body.result.isError, true);
  assert.match(mcpBadPath.body.result.content[0].text, /OUTPUT_PATH_DISABLED|stdio MCP/i);

  const mcpMp3 = await callMcp(2, 'gemini_generate_music', { prompt: 'Lo-fi', include_cover: true });
  assert.notEqual(mcpMp3.body.result.isError, true);
  assert.equal(mcpMp3.body.result.content[1].type, 'audio');
  assert.equal(mcpMp3.body.result.content[1].mimeType, 'audio/mpeg');
  assert.equal(mcpMp3.body.result.content[2].type, 'image');
  assert.equal(mcpMp3.body.result._meta.durationMs, 88533);

  const mcpMp4 = await callMcp(3, 'gemini_generate_music', { prompt: 'Lo-fi video', format: 'mp4' });
  assert.notEqual(mcpMp4.body.result.isError, true);
  assert.equal(mcpMp4.body.result.content[1].type, 'resource');
  assert.equal(mcpMp4.body.result.content[1].resource.mimeType, 'video/mp4');

  forceHugeMp3 = true;
  const mcpHuge = await callMcp(4, 'gemini_generate_music', { prompt: 'Too big' });
  forceHugeMp3 = false;
  assert.equal(mcpHuge.res.status, 200);
  assert.equal(mcpHuge.res.headers.get('x-should-retry'), 'false');
  assert.equal(mcpHuge.body.result.isError, true);
  assert.equal(mcpHuge.body.result._meta?.retryable, false);
  assert.equal(mcpHuge.body.result._meta?.generationCommitted, true);
  assert.match(mcpHuge.body.result.content[0].text, /inline delivery limit|exceeds/i);
  assert.ok(MAX_HTTP_MCP_INLINE_MUSIC_BYTES < MAX_HTTP_MCP_TOTAL_RESPONSE_BYTES);
});

test('Review P1/P2 regressions: malformed field 38 evidence blocks failover, timeout preserves X-Should-Retry: false, cover timeout keeps music, and cover save failure warns without dropping track', async (t) => {
  const mp3 = makeValidMp3Bytes();
  let mode = 'corrupt_opts_grpc14';
  let openCount = 0;

  const { dir, store, postJson } = await setupMediaGateway(t, {
    prefix: 'gw-music-reg-',
    settings: { timeoutMs: 1_000 },
    accountList: [
      { id: 'acc-1', enabled: true, status: 'ready', subscription: { tier: 'plus', rpc: 'GetUserStatus' } },
      { id: 'acc-2', enabled: true, status: 'ready', subscription: { tier: 'plus', rpc: 'GetUserStatus' } },
    ],
    openTurn: (_token, opts) => {
      openCount++;
      if (mode === 'corrupt_opts_grpc14') {
        const corruptTrack = Buffer.concat([
          s(2, VALID_COVER_URL),
          m(3, Buffer.concat([m(1, Buffer.concat([v(1, 60), v(2, 0)])), v(2, 1024), v(3, 1024)])),
          m(8, Buffer.from([0xff, 0xff, 0xff])),
        ]);
        const corruptFrame = Buffer.concat([v(1, 1), m(1003, m(1, m(1, m(5, m(1, m(38, m(1, m(1, corruptTrack))))))))]);
        return makeFakeTurn([corruptFrame], { type: 'end', httpStatus: 503, grpcStatus: 14 });
      }
      if (mode === 'phase1_timeout_after_track') {
        return {
          cancel() {},
          events: (async function* () {
            yield { type: 'frame', bytes: makeMusicResponseFrame() };
            await new Promise((resolve) => opts.signal?.addEventListener('abort', resolve, { once: true }));
            throw Object.assign(new Error('aborted'), { code: 'REQUEST_CANCELLED' });
          })(),
        };
      }
      return makeFakeTurn([makeMusicResponseFrame()]);
    },
    downloadGeneratedMusic: async () => {
      if (mode === 'phase2_econnreset') throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
      return { data: mp3, format: 'mp3', mimeType: 'audio/mpeg' };
    },
    downloadGeneratedImage: async (_url, _tok, { signal }) => {
      if (mode === 'cover_hangs') {
        await new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('cover aborted')), { once: true }));
      }
      return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 };
    },
  });

  openCount = 0;
  mode = 'corrupt_opts_grpc14';
  const r1 = await postJson('/v1/music/generations', { prompt: 'No replay on partial field 38' });
  assert.equal(r1.status, 503);
  assert.equal(r1.headers.get('x-should-retry'), 'false');
  assert.equal(openCount, 1);

  openCount = 0;
  mode = 'phase1_timeout_after_track';
  const r2 = await postJson('/v1/music/generations', { prompt: 'Timeout after commit' });
  assert.equal(r2.status, 504);
  assert.equal(r2.headers.get('x-should-retry'), 'false');
  assert.equal(openCount, 1);

  store.updateSettings({ timeoutMs: 2_000 });
  openCount = 0;
  mode = 'cover_hangs';
  const r3 = await postJson('/v1/music/generations', { prompt: 'Keep track if cover hangs', include_cover: true });
  assert.equal(r3.status, 200);
  const j3 = await r3.json();
  assert.equal(Buffer.from(j3.data[0].b64_json, 'base64').equals(mp3), true);
  assert.equal(j3.data[0].cover_b64_json, undefined);

  openCount = 0;
  mode = 'phase2_econnreset';
  const r4 = await postJson('/v1/music/generations', { prompt: 'Raw ECONNRESET in phase 2' });
  assert.equal(r4.headers.get('x-should-retry'), 'false');
  assert.equal(openCount, 1);

  // Standalone MCP & CLI keep primary music track and warn if optional cover save fails after preflight
  const coverConflictDir = path.join(dir, 'cover-dir');
  fs.mkdirSync(coverConflictDir);
  const coverRacePath = path.join(coverConflictDir, 'cover.png');
  const env = isolatedEnvFor(dir);
  const authManager = makeMockAuthManager({ access: 'tok-local', subscriptionTier: 'plus' });
  const raceHandlers = createIsolatedMcpHandlers(t, dir, {
    authManager,
    defaultMusicOutputDir: path.join(dir, 'default-race'),
    openTurn: () => makeFakeTurn([makeMusicResponseFrame()]),
    downloadGeneratedMusic: async () => { fs.writeFileSync(coverRacePath, 'preexisting'); return { data: mp3, format: 'mp3', mimeType: 'audio/mpeg' }; },
    downloadGeneratedImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
  });
  const mcpTrackOut = path.join(dir, 'mcp-kept.mp3');
  const mcpRaceRes = await raceHandlers.callTool('gemini_generate_music', { prompt: 'Keep my song', output_path: mcpTrackOut, cover_output_path: coverRacePath });
  assert.notEqual(mcpRaceRes.isError, true);
  assert.equal(fs.readFileSync(mcpTrackOut).equals(mp3), true);
  assert.equal(mcpRaceRes._meta.path, mcpTrackOut);
  assert.match(mcpRaceRes._meta.coverWarning, /Failed to save optional cover art/i);
  fs.rmSync(coverRacePath, { force: true });

  const cliTrackOut = path.join(dir, 'cli-kept.mp3');
  const cKept = await runCliCapture(['music', 'Keep CLI song', '-o', cliTrackOut, '--cover', coverRacePath, '--json'], { cwd: dir, stdinIsTTY: true, authManager, toolHandlers: raceHandlers, env });
  assert.equal(cKept.code, 0);
  const cliJson = JSON.parse(cKept.stdoutText);
  assert.equal(cliJson.ok, true);
  assert.equal(cliJson.path, cliTrackOut);
  assert.match(cliJson.coverWarning, /Failed to save optional cover art/i);
  assert.equal(fs.readFileSync(cliTrackOut).equals(mp3), true);
  assert.match(cKept.stderr, /Warning: Failed to save optional cover art/i);
});

test('standalone MCP gemini_generate_music and gemini-app music CLI save create-only files, cover art, raw stdout, and honor music feature toggle', async (t) => {
  const dir = makeTempDir(t, 'mcp-cli-music-');
  const env = isolatedEnvFor(dir);
  const mp3 = makeValidMp3Bytes();
  const mp4 = makeValidMp4Bytes(64, 0x11);
  const authManager = makeMockAuthManager({ access: 'tok-local', subscriptionTier: 'plus' });
  const settingsStore = createMcpFeatureSettingsStore({ settingsPath: path.join(dir, 'settings.json'), profile: 'antigravity' });
  const handlers = createIsolatedMcpHandlers(t, dir, {
    authManager,
    featureSettings: settingsStore,
    defaultMusicOutputDir: path.join(dir, 'default-music'),
    openTurn: () => makeFakeTurn([makeMusicResponseFrame()]),
    downloadGeneratedMusic: async (_url, _tok, { format }) => (format === 'mp4' ? { data: mp4, format: 'mp4', mimeType: 'video/mp4' } : { data: mp3, format: 'mp3', mimeType: 'audio/mpeg' }),
    downloadGeneratedImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
  });

  const trackOut = path.join(dir, 'song.mp3');
  const coverOut = path.join(dir, 'cover.png');
  const mcpRes = await handlers.callTool('gemini_generate_music', { prompt: 'Acoustic guitar melody', output_path: trackOut, cover_output_path: coverOut });
  assert.notEqual(mcpRes.isError, true);
  assert.equal(fs.readFileSync(trackOut).equals(mp3), true);
  assert.equal(fs.readFileSync(coverOut).equals(TINY_PNG), true);
  assert.equal(mcpRes._meta.path, trackOut);
  assert.equal(mcpRes._meta.coverPath, coverOut);

  const existRes = await handlers.callTool('gemini_generate_music', { prompt: 'Overwrite attempt', output_path: trackOut });
  assert.equal(existRes.isError, true);
  assert.match(existRes.content[0].text, /Refusing to overwrite/i);

  const samePath = path.join(dir, 'same.mp3');
  const sameRes = await handlers.callTool('gemini_generate_music', { prompt: 'Same path', output_path: samePath, cover_output_path: samePath });
  assert.equal(sameRes.isError, true);
  assert.match(sameRes.content[0].text, /distinct paths/i);

  settingsStore.setFeature('music', false);
  assert.equal(handlers.getTools().some((x) => x.name === 'gemini_generate_music'), false);
  const disRes = await handlers.callTool('gemini_generate_music', { prompt: 'Blocked' });
  assert.equal(disRes.isError, true);
  assert.match(disRes.content[0].text, /\[FEATURE_DISABLED\]/);
  settingsStore.setFeature('music', true);

  const cDefault = await runCliCapture(['music', 'Default filename check'], { cwd: dir, stdinIsTTY: true, authManager, toolHandlers: handlers, env });
  assert.equal(cDefault.code, 0, cDefault.stderr);
  const defaultOutPath = cDefault.stdoutText.trim();
  assert.match(defaultOutPath, /\.mp3$/);
  assert.equal(fs.readFileSync(defaultOutPath).equals(mp3), true);

  const cliMp4 = path.join(dir, 'cli-track.mp4');
  const cliCover = path.join(dir, 'cli-cover.png');
  const c1 = await runCliCapture(['music', 'Retro synth', '--format', 'mp4', '-o', cliMp4, '--cover', cliCover, '--json'], { cwd: dir, stdinIsTTY: true, authManager, toolHandlers: handlers, env });
  assert.equal(c1.code, 0, c1.stderr);
  const parsedJson = JSON.parse(c1.stdoutText);
  assert.equal(parsedJson.ok, true);
  assert.equal(parsedJson.path, cliMp4);
  assert.equal(parsedJson.coverPath, cliCover);
  assert.equal(parsedJson.format, 'mp4');
  assert.equal(fs.readFileSync(cliMp4).equals(mp4), true);
  assert.equal(fs.readFileSync(cliCover).equals(TINY_PNG), true);

  const cRaw = await runCliCapture(['music', 'Pipe me', '-o', '-'], { cwd: dir, stdinIsTTY: true, authManager, toolHandlers: handlers, env });
  assert.equal(cRaw.code, 0, cRaw.stderr);
  assert.equal(cRaw.stdout.equals(mp3), true);

  const cliPipeOut = path.join(dir, 'pipe-track.mp3');
  const cPipe = await runCliCapture(['music', '-o', cliPipeOut], { cwd: dir, stdinText: 'Ambient rain lo-fi beat', authManager, toolHandlers: handlers, env });
  assert.equal(cPipe.code, 0, cPipe.stderr);
  assert.equal(fs.readFileSync(cliPipeOut).equals(mp3), true);

  const sameCliOut = path.join(dir, 'dup-cli.mp3');
  for (const [argv, opts] of [
    [['music', 'x', '-o', '-', '--json'], {}],
    [['music', 'x', '-o', '-'], { stdoutIsTTY: true }],
    [['music', 'x', '-o', sameCliOut, '--cover', sameCliOut], {}],
    [['music', 'x', '--format', 'flac'], {}],
  ]) {
    assert.equal((await runCliCapture(argv, { cwd: dir, stdinIsTTY: true, authManager, toolHandlers: handlers, env, ...opts })).code, 2);
  }
});

test('Gateway POST /v1/music/generations routes lowest-sufficient-tier first (Free -> Plus -> Pro)', async (t) => {
  const mp3 = makeValidMp3Bytes();
  const openedTokens = [];
  const accountList = [
    { id: 'acc-pro', enabled: true, status: 'ready', subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 2, tier: 'pro' } },
    { id: 'acc-plus', enabled: true, status: 'ready', subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 4, tier: 'plus' } },
    { id: 'acc-free', enabled: true, status: 'ready', subscription: { source: 'official', provider: 'google-robin', rpc: 'GetUserStatus', status: 'ok', nativeTier: 1, tier: 'free' } },
  ];
  const { postJson } = await setupMediaGateway(t, {
    prefix: 'gw-music-tier-',
    accountList,
    openTurn: (tok) => { openedTokens.push(tok); return makeFakeTurn([makeMusicResponseFrame()]); },
    downloadGeneratedMusic: async () => ({ data: mp3, mimeType: 'audio/mpeg', filename: 'track.mp3' }),
  });

  const postMusic = async (prompt) => {
    const res = await postJson('/v1/music/generations', { prompt, model: 'lyria', format: 'mp3' });
    assert.equal(res.status, 200);
    return res.json();
  };

  await postMusic('Track 1 on Free');
  assert.equal(openedTokens.at(-1), 'tok-acc-free');

  accountList[2].enabled = false;
  await postMusic('Track 2 spills to Plus');
  assert.equal(openedTokens.at(-1), 'tok-acc-plus');

  accountList[1].enabled = false;
  await postMusic('Track 3 spills to Pro');
  assert.equal(openedTokens.at(-1), 'tok-acc-pro');
});
