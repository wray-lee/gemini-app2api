import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { EventEmitter } from 'node:events';
import { deflateSync } from 'node:zlib';
import { parse } from '../../native-wire/protobuf.mjs';

export const field = (bytes, n) => parse(bytes).find((f) => f.number === n)?.payload;
export const scalar = (bytes) => bytes?.reduce((n, b, i) => n + (b & 127) * 2 ** (7 * i), 0);

export const url = (data, mime = 'image/png') => `data:${mime};base64,${data.toString('base64')}`;

function pngChunk(type, data) {
  const bytes = Buffer.concat([Buffer.from(type), data]);
  const header = Buffer.alloc(4);
  const tail = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let j = 0; j < 8; j++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([header, bytes, tail]);
}

export function png({ width = 1, height = 1, padding = 0, animated = false } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    ...(animated ? [pngChunk('acTL', Buffer.alloc(8))] : []),
    ...(padding ? [pngChunk('tEXt', Buffer.alloc(padding, 65))] : []),
    pngChunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0]))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export const PNG = png();
// Independent 1x1 red JPEG/WebP encoded once with Pillow; no runtime image dependency.
export const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDi6KKK+ZP3E//Z', 'base64');
export const WEBP = Buffer.from('UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=', 'base64');
// Independent Pillow-encoded 1x1 red GIF87a and 4x4 2-frame animated GIF89a (NETSCAPE2.0 + GCE + cropped LCT frame).
export const GIF = Buffer.from('R0lGODdhAQABAIEAAP8AAAAAAAAAAAAAACwAAAAAAQABAAAIBAABBAQAOw==', 'base64');
export const GIF_ANIM = Buffer.from('R0lGODlhBAAEAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAABAAEAAAICQABCBxIsCCAgAAh+QQBCgADACwCAAIAAgACAIEA/wD/AAAAAP8AAAAIBwABDBggICAAOw==', 'base64');

export function makeGif({ version = 'GIF89a', width = 1, height = 1, gct = true, frames = [{ w: 1, h: 1, minCodeSize: 2, lzw: [0x44, 0x01] }], extensions = [], trailer = true, trailing = null } = {}) {
  const parts = [Buffer.from(version, 'latin1')];
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(width, 0);
  lsd.writeUInt16LE(height, 2);
  lsd[4] = gct ? 0x80 : 0x00;
  parts.push(lsd);
  if (gct) parts.push(Buffer.from([0, 0, 0, 255, 255, 255]));
  for (const ext of extensions) parts.push(ext);
  for (const frame of frames) {
    if (frame.gce) parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x00]));
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(frame.left ?? 0, 1);
    desc.writeUInt16LE(frame.top ?? 0, 3);
    desc.writeUInt16LE(frame.w, 5);
    desc.writeUInt16LE(frame.h, 7);
    desc[9] = frame.lct ? 0x80 : 0x00;
    parts.push(desc);
    if (frame.lct) parts.push(Buffer.from([255, 0, 0, 0, 255, 0]));
    parts.push(Buffer.from([frame.minCodeSize ?? 2]));
    const lzw = Buffer.from(frame.lzw ?? [0x44, 0x01]);
    if (lzw.length) parts.push(Buffer.from([lzw.length]), lzw);
    parts.push(Buffer.from([0x00]));
  }
  if (trailer) parts.push(Buffer.from([0x3b]));
  if (trailing) parts.push(Buffer.from(trailing));
  return Buffer.concat(parts);
}

export const image = (value = url(PNG), detail) => ({
  type: 'image_url',
  image_url: { url: value, ...(detail === undefined ? {} : { detail }) },
});
export const user = (parts = [image()]) => ({ role: 'user', content: parts });
export const rejected = (fn, code, status = 400) =>
  assert.throws(
    fn,
    (e) => e.code === code && e.status === status && !e.message.includes('data:') && !e.message.includes('127.0.0.1'),
  );

// Minimal synthetic container builders for audio/video magic-byte & contract tests.
export function synthWav() {
  const buf = Buffer.alloc(48);
  buf.write('RIFF', 0, 'latin1'); buf.writeUInt32LE(40, 4); buf.write('WAVE', 8, 'latin1');
  buf.write('fmt ', 12, 'latin1'); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24); buf.writeUInt32LE(32000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'latin1'); buf.writeUInt32LE(4, 40);
  return buf;
}
export function synthMp3Id3() {
  return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00])]);
}
export function synthMp3Raw() { return Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x01, 0x02]); }
export function synthFlac() {
  const buf = Buffer.alloc(42);
  buf.write('fLaC', 0, 'latin1'); buf[4] = 0x80; buf[5] = 0; buf[6] = 0; buf[7] = 34;
  return buf;
}
export function synthOgg() {
  const buf = Buffer.alloc(28);
  buf.write('OggS', 0, 'latin1'); buf[4] = 0; buf[26] = 1; buf[27] = 0;
  return buf;
}
export function synthWebm() {
  const buf = Buffer.alloc(20);
  buf[0] = 0x1a; buf[1] = 0x45; buf[2] = 0xdf; buf[3] = 0xa3;
  return buf;
}
export function synthFtyp(brand = 'isom') {
  const buf = Buffer.alloc(20);
  buf.writeUInt32BE(20, 0); buf.write('ftyp', 4, 'latin1'); buf.write(brand, 8, 'latin1');
  return buf;
}
export function synthAacAdts() { return Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x01, 0x1f, 0xfc]); }
export function synthMpegPs() {
  const buf = Buffer.alloc(20);
  buf[0] = 0x00; buf[1] = 0x00; buf[2] = 0x01; buf[3] = 0xba;
  return buf;
}

export async function serverFor(t, handler) {
  const server = http2.createServer();
  server.on('stream', handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  return () => http2.connect(`http://127.0.0.1:${server.address().port}`);
}

export function makeFakeH2Client(pingImpl) {
  const client = new EventEmitter();
  client.closed = false;
  client.destroyed = false;
  client.ping = pingImpl;
  client.close = () => { client.closed = true; client.emit('close'); };
  client.destroy = () => { client.destroyed = true; };
  let reqStream = null;
  client.request = () => {
    reqStream = new EventEmitter();
    reqStream.end = () => {};
    reqStream.close = () => {};
    setTimeout(() => reqStream.emit('response', { ':status': 200, 'content-type': 'application/grpc' }), 5);
    return reqStream;
  };
  return { client, getReq: () => reqStream };
}

export function mockOpenTurn(genFn, { getSafeStatus, cancel } = {}) {
  return (_token, opts) => ({
    events: genFn(opts),
    ...(getSafeStatus ? { getSafeStatus } : {}),
    cancel: cancel ?? (() => {}),
  });
}
