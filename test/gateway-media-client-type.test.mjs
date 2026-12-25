// Synthetic-only: verifies account clientType (desktop 1 vs mobile 21) reaches media and
// video-polling RPC metadata so custom OAuth desktop-bound accounts can use Veo/image/music.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parse, lengthDelimited as m } from '../native-wire/protobuf.mjs';
import { frameGrpcMessage } from '../native-wire/robin-current.mjs';
import { decodeConversationTurnVideosDetailed } from '../native-wire/robin-video.mjs';
import { decodeGeneratedImagesFromClientGenerateResponse, imageDownloadTicket } from '../native-wire/robin-assets.mjs';
import { pollNativeVideoTurn } from '../src/gateway/native-video-poll.mjs';
import {
  downloadGeneratedImage,
  normalizeImageGenerationRequest,
  runNativeImageGeneration,
} from '../src/gateway/native-image-generation.mjs';
import {
  normalizeMusicGenerationRequest,
  runNativeMusicGeneration,
} from '../src/gateway/native-music-generation.mjs';
import {
  normalizeVideoGenerationRequest,
  runNativeVideoGeneration,
} from '../src/gateway/native-video-generation.mjs';
import {
  TINY_PNG,
  SAMPLE_GG_DL_URL,
  makeValidMp3Bytes,
  makeValidMp4Bytes,
  makeFakeTurn,
  makeVideoProcessQueryFrame,
  makeGetConversationTurnPayload,
  makeMusicResponseFrame,
  buildImageGenResponseFrame,
  readVarintPayload,
  installIsolatedMediaHome,
  makeMockAccounts,
  setupMediaGateway,
} from './helpers/native-media-helpers.mjs';

installIsolatedMediaHome();

test('video generation forwards account clientType to ProcessQuery, polling and downloads', async () => {
  const mp4 = makeValidMp4Bytes();
  const seen = { open: null, poll: null, video: null, thumb: null };
  const norm = normalizeVideoGenerationRequest({ prompt: 'Drone shot', include_thumbnail: true });
  const result = await runNativeVideoGeneration('tok-1', norm, {
    clientType: 1,
    pollIntervalMs: 0,
    openTurn: (_tok, opts) => {
      seen.open = opts.clientType;
      return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'pending' })]);
    },
    pollTurn: async (_tok, _ids, opts) => {
      seen.poll = opts.clientType;
      return decodeConversationTurnVideosDetailed(makeGetConversationTurnPayload({ mode: 'available' }));
    },
    downloadVideo: async (_url, _tok, opts) => {
      seen.video = opts.clientType;
      return { data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' };
    },
    downloadThumbnail: async (_url, _tok, opts) => {
      seen.thumb = opts.clientType;
      return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 };
    },
    deleteConversation: async () => ({ ok: true }),
  });
  assert.equal(result.videos[0].mimeType, 'video/mp4');
  assert.deepEqual(seen, { open: 1, poll: 1, video: 1, thumb: 1 });
});

test('pollNativeVideoTurn writes clientType into GetConversationTurn RequestMetadata (default 21)', async () => {
  const capture = () => {
    const sent = [];
    const connect = () => {
      const client = new EventEmitter();
      client.destroy = () => {};
      client.request = () => {
        const req = new EventEmitter();
        req.end = (bytes) => {
          sent.push(bytes);
          const validFrame = frameGrpcMessage(makeGetConversationTurnPayload({ mode: 'available' }));
          req.emit('response', { ':status': 200 });
          req.emit('data', validFrame);
          req.emit('trailers', { 'grpc-status': '0' });
          req.emit('end');
          req.emit('close');
        };
        return req;
      };
      return client;
    };
    return { sent, connect };
  };
  const ids = { conversationId: 'c_1', requestId: 'r_1', responseId: 'rc_1' };
  const desktop = capture();
  await pollNativeVideoTurn('tok', ids, { origin: 'https://example.invalid', connect: desktop.connect, clientType: 1 });
  const desktopFields = parse(desktop.sent[0].subarray(5));
  const desktopMeta = parse(desktopFields.find((f) => f.number === 6).payload);
  assert.equal(readVarintPayload(desktopMeta.find((f) => f.number === 4).payload), 1);

  const mobile = capture();
  await pollNativeVideoTurn('tok', ids, { origin: 'https://example.invalid', connect: mobile.connect });
  const mobileMeta = parse(parse(mobile.sent[0].subarray(5)).find((f) => f.number === 6).payload);
  assert.equal(readVarintPayload(mobileMeta.find((f) => f.number === 4).payload), 21);
});

test('image and music generation forwards clientType to generation, download and cover calls', async () => {
  const mp3 = makeValidMp3Bytes();
  const imgSeen = {};
  await runNativeImageGeneration('tok', normalizeImageGenerationRequest({ prompt: 'apple' }), {
    clientType: 1,
    openTurn: (_tok, opts) => {
      imgSeen.open = opts.clientType;
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadImage: async (_url, _tok, opts) => {
      imgSeen.download = opts.clientType;
      return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 };
    },
  });
  assert.deepEqual(imgSeen, { open: 1, download: 1 });

  const musicSeen = {};
  await runNativeMusicGeneration('tok', normalizeMusicGenerationRequest({ prompt: 'lofi', include_cover: true }), {
    clientType: 1,
    openTurn: (_tok, opts) => {
      musicSeen.open = opts.clientType;
      return makeFakeTurn([makeMusicResponseFrame()]);
    },
    downloadMusic: async (_url, _tok, opts) => {
      musicSeen.download = opts.clientType;
      return { data: mp3, format: 'mp3', mimeType: 'audio/mpeg' };
    },
    downloadCover: async (_url, _tok, opts) => {
      musicSeen.cover = opts.clientType;
      return { data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 };
    },
  });
  assert.deepEqual(musicSeen, { open: 1, download: 1, cover: 1 });
});

test('image download ticket RPC uses supplied clientType and defaults to 21', async () => {
  const frame = buildImageGenResponseFrame({ width: 1024, height: 1024 });
  const inner = parse(parse(frame)[0].payload)[0].payload;
  const [asset] = decodeGeneratedImagesFromClientGenerateResponse(inner);
  assert.ok(imageDownloadTicket(asset).length > 0);

  const runDownload = async (clientType) => {
    let capturedMeta = null;
    const connect = (origin) => {
      assert.equal(origin, 'https://robinfrontend-pa.googleapis.com');
      const client = new EventEmitter();
      client.destroy = () => {};
      client.request = () => {
        const req = new EventEmitter();
        req.end = (bytes) => {
          const fields = parse(bytes.subarray(5));
          const metaField = fields.find((f) => f.number === 2);
          const meta = parse(metaField.payload);
          capturedMeta = readVarintPayload(meta.find((f) => f.number === 4).payload);
          req.emit('response', { ':status': 200 });
          req.emit('data', frameGrpcMessage(m(1, Buffer.from(`${SAMPLE_GG_DL_URL}=s0`))));
          req.emit('trailers', { 'grpc-status': '0' });
          req.emit('end');
        };
        return req;
      };
      return client;
    };
    await downloadGeneratedImage(asset.url, 'synthetic', {
      asset,
      quality: 'high',
      clientType,
      connect,
      fetchImpl: async () => new Response(TINY_PNG, { headers: { 'content-type': 'image/png' } }),
    });
    return capturedMeta;
  };
  assert.equal(await runDownload(1), 1);
  assert.equal(await runDownload(null), 21);
});

test('gateway media execution resolves account clientTypeFor for image, music and video', async (t) => {
  const mp4 = makeValidMp4Bytes();
  const opened = [];
  const mockAccounts = {
    ...makeMockAccounts([
      { id: 'acc-desktop', enabled: true, status: 'ready', subscription: { tier: 'pro', rpc: 'GetUserStatus' } },
    ]),
    clientTypeFor: () => 1,
  };
  const { postJson } = await setupMediaGateway(t, {
    prefix: 'gw-media-ct-',
    accounts: mockAccounts,
    videoPollIntervalMs: 1,
    openTurn: (_token, opts) => {
      opened.push(opts.nativeToolMode);
      assert.equal(opts.clientType, 1);
      if (opts.nativeToolMode === 'video_generation') return makeFakeTurn([makeVideoProcessQueryFrame({ mode: 'available' })]);
      if (opts.nativeToolMode === 'music_generation') return makeFakeTurn([makeMusicResponseFrame()]);
      return makeFakeTurn([buildImageGenResponseFrame()]);
    },
    downloadGeneratedVideo: async () => ({ data: mp4, mimeType: 'video/mp4', filename: 'video.mp4' }),
    downloadGeneratedMusic: async () => ({ data: makeValidMp3Bytes(), format: 'mp3', mimeType: 'audio/mpeg' }),
    downloadGeneratedImage: async () => ({ data: TINY_PNG, mimeType: 'image/png', width: 1, height: 1 }),
  });

  const img = await postJson('/v1/images/generations', { prompt: 'apple' });
  assert.equal(img.status, 200);
  const music = await postJson('/v1/music/generations', { prompt: 'lofi' });
  assert.equal(music.status, 200);
  const video = await postJson('/v1/videos/generations', { prompt: 'waves' });
  assert.equal(video.status, 200);
  assert.deepEqual(opened.sort(), ['image_generation', 'music_generation', 'video_generation']);
});
