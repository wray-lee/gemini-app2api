import zlib from 'node:zlib';
import { NATIVE_ATTACHMENT_EXTENSIONS, attachmentKindForMime } from '../native-wire/robin-current.mjs';
import { parseRemoteImageUrl } from './image-url.mjs';
import { protocolError } from './tool-protocol.mjs';

export const MAX_IMAGES = 256;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 256 * 1024 * 1024;
export const MAX_IMAGE_URL_BYTES = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 1024;
export const MAX_TOTAL_IMAGE_URL_BYTES = Math.ceil(MAX_TOTAL_IMAGE_BYTES / 3) * 4 + MAX_IMAGES * 1024;
export const SUPPORTED_IMAGE_MIMES = Object.freeze(
  Object.keys(NATIVE_ATTACHMENT_EXTENSIONS).filter(mime => attachmentKindForMime(mime) === 'image'),
);
const SUPPORTED_IMAGE_MIME_SET = new Set(SUPPORTED_IMAGE_MIMES);
export const SUPPORTED_DOCUMENT_MIMES = Object.freeze(
  Object.keys(NATIVE_ATTACHMENT_EXTENSIONS).filter(mime => attachmentKindForMime(mime) === 'document'),
);
const SUPPORTED_DOCUMENT_MIME_SET = new Set(SUPPORTED_DOCUMENT_MIMES);
const OOXML_DOCUMENT_MIME_SET = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);
const TEXT_DOCUMENT_MIME_SET = new Set([
  'text/plain', 'text/markdown', 'text/csv', 'application/json', 'text/html', 'application/xml', 'text/xml',
]);
const ZIP_EOCD_SIG = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
export const MAX_GIF_BLOCKS = 16384;
export const MAX_GIF_SUBBLOCKS = 262144;
export const AUDIO_FORMAT_MIMES = Object.freeze({
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  webm: 'audio/webm',
});
export const AUDIO_MIME_FORMATS = Object.freeze({
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/webm': 'webm',
});
export const VIDEO_MIME_ALIASES = Object.freeze({
  'video/mp4': 'video/mp4',
  'video/webm': 'video/webm',
  'video/quicktime': 'video/quicktime',
  'video/mov': 'video/quicktime',
  'video/mpeg': 'video/mpeg',
});
const MAX_PIXELS = 40_000_000;
const fail = (code, status = 400) => { throw protocolError(code, status); };
const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
let crcTable = null;
export function jsCrc32(bytes) {
  if (!crcTable) {
    crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
      for (let i = 0; i < 8; i++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
      return value >>> 0;
    });
  }
  let value = 0xffffffff;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 255] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}
// Node 22 added zlib.crc32() in 22.2.0 while package.json supports >=22.0.0;
// feature-detect once and keep the standard JS implementation as fallback.
export function createCrc32(zlibModule = zlib) {
  return typeof zlibModule?.crc32 === 'function'
    ? bytes => zlibModule.crc32(bytes) >>> 0
    : jsCrc32;
}
const crc32 = createCrc32();
function base64Sextet(code) {
  if (code >= 65 && code <= 90) return code - 65;       // A-Z
  if (code >= 97 && code <= 122) return code - 71;      // a-z
  if (code >= 48 && code <= 57) return code + 4;        // 0-9
  if (code === 43) return 62;                           // +
  if (code === 47) return 63;                           // /
  return -1;
}
export function hasCanonicalBase64Tail(b64) {
  const len = b64.length;
  if (!len || (len & 3)) return false;
  if (b64.charCodeAt(len - 1) !== 61) return true;
  if (b64.charCodeAt(len - 2) === 61) {
    const sextet = base64Sextet(b64.charCodeAt(len - 3));
    return sextet >= 0 && (sextet & 0x0f) === 0;
  }
  const sextet = base64Sextet(b64.charCodeAt(len - 2));
  return sextet >= 0 && (sextet & 0x03) === 0;
}
// Structural checks only: the gateway never decompresses or renders caller images.
// Returns [width, height, canonicalEnd] so harmless vendor metadata trailing a
// valid PNG/JPEG/WebP container can be stripped cleanly before canonicalization.
function dimensions(bytes, mimeType) {
  if (mimeType === 'image/png') {
    if (bytes.length < 57 || !bytes.subarray(0, 8).equals(pngMagic) || bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') fail('INVALID_IMAGE_BYTES');
    let offset = 8, ended = false, chunks = 0, hasData = false;
    while (offset + 12 <= bytes.length) {
      if (++chunks > 2048) fail('INVALID_IMAGE_BYTES');
      const length = bytes.readUInt32BE(offset), type = bytes.toString('latin1', offset + 4, offset + 8);
      if (!/^[A-Za-z]{4}$/.test(type) || length > bytes.length - offset - 12) fail('INVALID_IMAGE_BYTES');
      if (['acTL', 'fcTL', 'fdAT'].includes(type)) fail('UNSUPPORTED_ANIMATED_IMAGE');
      if ((type === 'IHDR' && offset !== 8) || bytes.readUInt32BE(offset + 8 + length) !== crc32(bytes.subarray(offset + 4, offset + 8 + length))) fail('INVALID_IMAGE_BYTES');
      if (type === 'IDAT' && length) hasData = true;
      offset += length + 12;
      if (type === 'IEND') { if (length || !hasData) fail('INVALID_IMAGE_BYTES'); ended = true; break; }
    }
    if (!ended) fail('INVALID_IMAGE_BYTES');
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20), offset];
  }
  if (mimeType === 'image/jpeg') {
    if (bytes.length < 12 || bytes[0] !== 255 || bytes[1] !== 216) fail('INVALID_IMAGE_BYTES');
    let offset = 2, result = null, hasScan = false, segments = 0;
    while (offset + 2 <= bytes.length) {
      if (++segments > 4096) fail('INVALID_IMAGE_BYTES');
      if (bytes[offset++] !== 255) fail('INVALID_IMAGE_BYTES');
      while (offset < bytes.length && bytes[offset] === 255) offset++;
      if (offset >= bytes.length) fail('INVALID_IMAGE_BYTES');
      const marker = bytes[offset++];
      if (marker === 217) {
        if (!result || !hasScan) fail('INVALID_IMAGE_BYTES');
        return [result[0], result[1], offset];
      }
      if (marker === 0 || marker === 216) fail('INVALID_IMAGE_BYTES');
      if (marker === 1 || (marker >= 208 && marker <= 215)) continue;
      if (offset + 2 > bytes.length) fail('INVALID_IMAGE_BYTES');
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || length > bytes.length - offset) fail('INVALID_IMAGE_BYTES');
      if (marker === 218) {
        if (!result || length < 6) fail('INVALID_IMAGE_BYTES');
        offset += length;
        hasScan = true;
        let scanBytes = 0, foundMarker = false;
        while (offset < bytes.length) {
          const idx = bytes.indexOf(255, offset);
          if (idx < 0 || idx + 1 >= bytes.length) fail('INVALID_IMAGE_BYTES');
          scanBytes += idx - offset;
          if (bytes[idx + 1] === 0) {
            scanBytes += 2;
            offset = idx + 2;
            continue;
          }
          let next = idx + 1;
          while (next < bytes.length && bytes[next] === 255) next++;
          if (next >= bytes.length) fail('INVALID_IMAGE_BYTES');
          const b = bytes[next];
          if (b === 0) fail('INVALID_IMAGE_BYTES');
          if (b >= 208 && b <= 215) {
            offset = next + 1;
            continue;
          }
          offset = next - 1;
          foundMarker = true;
          break;
        }
        if (!foundMarker || !scanBytes) fail('INVALID_IMAGE_BYTES');
        continue;
      }
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker)) {
        if (result || length < 8 || !bytes[offset + 7] || length !== 8 + 3 * bytes[offset + 7]) fail('INVALID_IMAGE_BYTES');
        result = [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)];
      }
      offset += length;
    }
    fail('INVALID_IMAGE_BYTES');
  }
  if (mimeType === 'image/webp') {
    if (bytes.length < 26 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP') fail('INVALID_IMAGE_BYTES');
    const riffEnd = bytes.readUInt32LE(4) + 8;
    if (riffEnd < 26 || riffEnd > bytes.length) fail('INVALID_IMAGE_BYTES');
    let offset = 12, chunks = 0, canvas, pixels;
    while (offset + 8 <= riffEnd) {
      if (++chunks > 2048) fail('INVALID_IMAGE_BYTES');
      const kind = bytes.toString('latin1', offset, offset + 4), size = bytes.readUInt32LE(offset + 4), start = offset + 8;
      if (size > riffEnd - start || start + size + (size & 1) > riffEnd) fail('INVALID_IMAGE_BYTES');
      if (kind === 'ANIM' || kind === 'ANMF') fail('UNSUPPORTED_ANIMATED_IMAGE');
      if (kind === 'VP8X') {
        if (offset !== 12 || size !== 10) fail('INVALID_IMAGE_BYTES');
        if (bytes[start] & 2) fail('UNSUPPORTED_ANIMATED_IMAGE');
        canvas = [bytes.readUIntLE(start + 4, 3) + 1, bytes.readUIntLE(start + 7, 3) + 1];
      } else if (kind === 'VP8 ' || kind === 'VP8L') {
        if (pixels || (!canvas && offset !== 12)) fail('INVALID_IMAGE_BYTES');
        if (kind === 'VP8 ' && size >= 10 && !(bytes[start] & 1) && bytes[start + 3] === 157 && bytes[start + 4] === 1 && bytes[start + 5] === 42) pixels = [bytes.readUInt16LE(start + 6) & 16383, bytes.readUInt16LE(start + 8) & 16383];
        else if (kind === 'VP8L' && size >= 5 && bytes[start] === 47) pixels = [1 + bytes[start + 1] + ((bytes[start + 2] & 63) << 8), 1 + (bytes[start + 2] >> 6) + (bytes[start + 3] << 2) + ((bytes[start + 4] & 15) << 10)];
        else fail('INVALID_IMAGE_BYTES');
      }
      offset = start + size + (size & 1);
    }
    if (offset !== riffEnd || !pixels || (canvas && (canvas[0] !== pixels[0] || canvas[1] !== pixels[1]))) fail('INVALID_IMAGE_BYTES');
    return [pixels[0], pixels[1], riffEnd];
  }
  if (mimeType === 'image/gif') {
    if (bytes.length < 26) fail('INVALID_IMAGE_BYTES');
    const header = bytes.toString('latin1', 0, 6);
    if (header !== 'GIF87a' && header !== 'GIF89a') fail('INVALID_IMAGE_BYTES');
    const width = bytes.readUInt16LE(6), height = bytes.readUInt16LE(8), packed = bytes[10];
    if (!width || !height) fail('INVALID_IMAGE_BYTES');
    let offset = 13 + ((packed & 0x80) ? 3 * (1 << ((packed & 0x07) + 1)) : 0);
    if (offset >= bytes.length) fail('INVALID_IMAGE_BYTES');
    let blocks = 0, subBlocks = 0, frameCount = 0, ended = false;
    const skipSubBlocks = requireNonEmpty => {
      let hasData = false;
      while (offset < bytes.length) {
        if (++subBlocks > MAX_GIF_SUBBLOCKS) fail('INVALID_IMAGE_BYTES');
        const subLen = bytes[offset++];
        if (subLen === 0) {
          if (requireNonEmpty && !hasData) fail('INVALID_IMAGE_BYTES');
          return;
        }
        if (offset + subLen > bytes.length) fail('INVALID_IMAGE_BYTES');
        hasData = true;
        offset += subLen;
      }
      fail('INVALID_IMAGE_BYTES');
    };
    while (offset < bytes.length) {
      if (++blocks > MAX_GIF_BLOCKS) fail('INVALID_IMAGE_BYTES');
      const introducer = bytes[offset++];
      if (introducer === 0x3b) {
        if (!frameCount || offset !== bytes.length) fail('INVALID_IMAGE_BYTES');
        ended = true;
        break;
      }
      if (introducer === 0x2c) {
        if (offset + 9 > bytes.length) fail('INVALID_IMAGE_BYTES');
        const left = bytes.readUInt16LE(offset), top = bytes.readUInt16LE(offset + 2);
        const imgW = bytes.readUInt16LE(offset + 4), imgH = bytes.readUInt16LE(offset + 6), imgPacked = bytes[offset + 8];
        offset += 9;
        if (!imgW || !imgH || left + imgW > width || top + imgH > height) fail('INVALID_IMAGE_BYTES');
        if (imgPacked & 0x80) offset += 3 * (1 << ((imgPacked & 0x07) + 1));
        if (offset >= bytes.length) fail('INVALID_IMAGE_BYTES');
        const minCodeSize = bytes[offset++];
        if (minCodeSize < 2 || minCodeSize > 8) fail('INVALID_IMAGE_BYTES');
        skipSubBlocks(true);
        frameCount++;
        continue;
      }
      if (introducer === 0x21) {
        if (offset >= bytes.length) fail('INVALID_IMAGE_BYTES');
        const label = bytes[offset++];
        if (label === 0xf9) {
          if (offset + 6 > bytes.length || bytes[offset] !== 4 || bytes[offset + 5] !== 0) fail('INVALID_IMAGE_BYTES');
          offset += 6;
          continue;
        }
        skipSubBlocks(false);
        continue;
      }
      fail('INVALID_IMAGE_BYTES');
    }
    if (!ended) fail('INVALID_IMAGE_BYTES');
    return [width, height, bytes.length];
  }
  fail('UNSUPPORTED_IMAGE_FORMAT');
}
const QUICKTIME_ATOMS = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);
// Lightweight, bounded binary container/magic-byte verification for audio and video.
// Never decompresses, transcodes, or executes caller media.
export function validateMediaContainer(bytes, mimeType) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) fail('INVALID_MEDIA_BYTES');
  if (mimeType === 'audio/wav') {
    if (bytes.length < 44 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WAVE') fail('INVALID_MEDIA_BYTES');
    if (bytes.readUInt32LE(4) < 36) fail('INVALID_MEDIA_BYTES');
    let offset = 12, chunks = 0, hasFmt = false, hasData = false;
    while (offset + 8 <= bytes.length && ++chunks <= 256) {
      const id = bytes.toString('latin1', offset, offset + 4);
      const size = bytes.readUInt32LE(offset + 4);
      const next = offset + 8 + size + (size & 1);
      if (offset + 8 + size > bytes.length || next <= offset) break;
      if (id === 'fmt ' && size >= 16) hasFmt = true;
      else if (id === 'data' && size > 0) hasData = true;
      if (hasFmt && hasData) return;
      offset = next;
    }
    fail('INVALID_MEDIA_BYTES');
  }
  if (mimeType === 'audio/flac') {
    if (bytes.length < 42 || bytes.toString('latin1', 0, 4) !== 'fLaC') fail('INVALID_MEDIA_BYTES');
    const blockType = bytes[4] & 0x7f;
    const blockLen = (bytes[5] << 16) | (bytes[6] << 8) | bytes[7];
    if (blockType !== 0 || blockLen !== 34) fail('INVALID_MEDIA_BYTES');
    return;
  }
  if (mimeType === 'audio/ogg') {
    if (bytes.length < 27 || bytes.toString('latin1', 0, 4) !== 'OggS' || bytes[4] !== 0 || 27 + bytes[26] > bytes.length) fail('INVALID_MEDIA_BYTES');
    return;
  }
  if (mimeType === 'audio/webm' || mimeType === 'video/webm') {
    if (bytes.length < 16 || bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) fail('INVALID_MEDIA_BYTES');
    return;
  }
  if (mimeType === 'audio/mp4' || mimeType === 'video/mp4') {
    if (bytes.length < 16 || bytes.toString('latin1', 4, 8) !== 'ftyp') fail('INVALID_MEDIA_BYTES');
    const boxSize = bytes.readUInt32BE(0);
    let brandOffset = 8;
    if (boxSize === 1) {
      if (bytes.length < 24) fail('INVALID_MEDIA_BYTES');
      const largeSize = bytes.readBigUInt64BE(8);
      if (largeSize < 24n || largeSize > BigInt(bytes.length)) fail('INVALID_MEDIA_BYTES');
      brandOffset = 16;
    } else if (boxSize < 16 || boxSize > bytes.length) {
      fail('INVALID_MEDIA_BYTES');
    }
    if (mimeType === 'video/mp4') {
      const majorBrand = bytes.toString('latin1', brandOffset, brandOffset + 4);
      if (majorBrand === 'M4A ' || majorBrand === 'M4B ' || majorBrand === 'M4P ') fail('INVALID_MEDIA_BYTES');
    }
    return;
  }
  if (mimeType === 'video/quicktime') {
    if (bytes.length < 12) fail('INVALID_MEDIA_BYTES');
    const atom = bytes.toString('latin1', 4, 8);
    if (!QUICKTIME_ATOMS.has(atom)) fail('INVALID_MEDIA_BYTES');
    const boxSize = bytes.readUInt32BE(0);
    if (boxSize === 1) {
      if (bytes.length < 16) fail('INVALID_MEDIA_BYTES');
      const largeSize = bytes.readBigUInt64BE(8);
      if (largeSize < 16n || largeSize > BigInt(bytes.length)) fail('INVALID_MEDIA_BYTES');
    } else if (boxSize !== 0 && (boxSize < 8 || boxSize > bytes.length)) {
      fail('INVALID_MEDIA_BYTES');
    }
    return;
  }
  if (mimeType === 'audio/mpeg') {
    if (bytes.length < 4) fail('INVALID_MEDIA_BYTES');
    const hasMpegSync = (off) => off + 3 <= bytes.length &&
      bytes[off] === 0xff && (bytes[off + 1] & 0xe0) === 0xe0 &&
      (bytes[off + 1] & 0x18) !== 0x08 && (bytes[off + 1] & 0x06) !== 0x00 &&
      (bytes[off + 2] & 0xf0) !== 0xf0 && (bytes[off + 2] & 0x0c) !== 0x0c;
    if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
      if (bytes.length < 10 || bytes[3] > 4 || bytes[4] === 0xff || bytes[5] === 0xff || (bytes[6] | bytes[7] | bytes[8] | bytes[9]) & 0x80) fail('INVALID_MEDIA_BYTES');
      const tagSize = (bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9];
      let off = 10 + tagSize + ((bytes[5] & 0x10) ? 10 : 0);
      if (off + 3 > bytes.length) fail('INVALID_MEDIA_BYTES');
      const limit = Math.min(bytes.length - 3, off + 4096);
      while (off < limit && bytes[off] === 0) off++;
      if (!hasMpegSync(off)) fail('INVALID_MEDIA_BYTES');
      return;
    }
    if (!hasMpegSync(0)) fail('INVALID_MEDIA_BYTES');
    return;
  }
  if (mimeType === 'audio/aac') {
    if (bytes.length < 7) fail('INVALID_MEDIA_BYTES');
    const isAdts = bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0 && ((bytes[2] >> 2) & 0x0f) < 13;
    const isAdif = bytes.toString('latin1', 0, 4) === 'ADIF';
    if (!isAdts && !isAdif) fail('INVALID_MEDIA_BYTES');
    return;
  }
  if (mimeType === 'video/mpeg') {
    if (bytes.length < 16) fail('INVALID_MEDIA_BYTES');
    const isPs = bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && (bytes[3] === 0xba || bytes[3] === 0xb3 || bytes[3] === 0xbb);
    const isTs = bytes.length >= 192 && bytes[0] === 0x47 && bytes[188] === 0x47;
    if (!isPs && !isTs) fail('INVALID_MEDIA_BYTES');
    return;
  }
  if (mimeType === 'application/pdf') {
    if (bytes.length < 24) fail('INVALID_MEDIA_BYTES');
    const headLen = Math.min(bytes.length, 1024);
    const head = bytes.toString('latin1', 0, headLen);
    const headMatch = /%PDF-[12]\.[0-7]/.exec(head);
    if (!headMatch) fail('INVALID_MEDIA_BYTES');
    const tailStart = Math.max(0, bytes.length - 4096);
    const tail = bytes.toString('latin1', tailStart);
    const eofIdx = tail.lastIndexOf('%%EOF');
    if (eofIdx < 0 || tailStart + eofIdx <= headMatch.index + headMatch[0].length) fail('INVALID_MEDIA_BYTES');
    return;
  }
  if (OOXML_DOCUMENT_MIME_SET.has(mimeType)) {
    // Require ZIP local file header at offset 0 and a >=22-byte EOCD within trailing 65557 bytes (reject bare empty ZIP).
    if (bytes.length < 30 || bytes.readUInt32LE(0) !== 0x04034b50) fail('INVALID_MEDIA_BYTES');
    const tailStart = Math.max(4, bytes.length - 65557);
    const eocdRel = bytes.subarray(tailStart).lastIndexOf(ZIP_EOCD_SIG);
    if (eocdRel < 0 || bytes.length - (tailStart + eocdRel) < 22) fail('INVALID_MEDIA_BYTES');
    return;
  }
  if (TEXT_DOCUMENT_MIME_SET.has(mimeType)) {
    if (bytes.includes(0)) fail('INVALID_MEDIA_BYTES');
    try { strictUtf8Decoder.decode(bytes); } catch { fail('INVALID_MEDIA_BYTES'); }
    return;
  }
  fail('UNSUPPORTED_MEDIA_FORMAT');
}
function decodeStrictBase64(b64, invalidCode, tooLargeCode) {
  if (typeof b64 !== 'string' || !b64.length) fail(invalidCode);
  if (Buffer.byteLength(b64) > MAX_IMAGE_URL_BYTES) fail(tooLargeCode, 413);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || !hasCanonicalBase64Tail(b64)) fail(invalidCode);
  const pad = b64.charCodeAt(b64.length - 1) === 61 ? (b64.charCodeAt(b64.length - 2) === 61 ? 2 : 1) : 0;
  const expectedBytes = (b64.length / 4) * 3 - pad;
  if (!expectedBytes || expectedBytes > MAX_IMAGE_BYTES) fail(expectedBytes > MAX_IMAGE_BYTES ? tooLargeCode : invalidCode, expectedBytes > MAX_IMAGE_BYTES ? 413 : 400);
  const data = Buffer.from(b64, 'base64');
  if (data.length !== expectedBytes) fail(invalidCode);
  return data;
}
const validatedImageCaches = new WeakMap();

function lookupValidatedCache(cacheHandle, url, expectedKind = 'image') {
  if (typeof url !== 'string' || !url.startsWith('data:')) return null;
  const store = cacheHandle && typeof cacheHandle === 'object' ? validatedImageCaches.get(cacheHandle) : undefined;
  if (!store) return null;
  const rec = store.get(url);
  if (!rec) return null;
  const recKind = rec.kind ?? 'image';
  if (recKind !== expectedKind) return null;
  if (rec.url === url || rec.rawUrl === url) return { kind: recKind, mimeType: rec.mimeType, data: rec.data, width: rec.width, height: rec.height, url: rec.url };
  const comma = rec.url.indexOf(',');
  if (
    comma > 0 &&
    url.length === rec.url.length &&
    url.indexOf(',') === comma &&
    url.slice(0, comma).toLowerCase() === rec.url.slice(0, comma) &&
    url.slice(comma) === rec.url.slice(comma)
  ) {
    return { kind: recKind, mimeType: rec.mimeType, data: rec.data, width: rec.width, height: rec.height, url: rec.url };
  }
  return null;
}

function storeValidatedImageRecord(store, rawUrl, decoded) {
  const record = Object.freeze({
    mimeType: decoded.mimeType,
    data: decoded.data,
    width: decoded.width,
    height: decoded.height,
    url: decoded.url,
    ...(rawUrl !== decoded.url ? { rawUrl } : {}),
  });
  store.set(rawUrl, record);
  store.set(record.url, record);
  return record;
}

/**
 * Unforgeable, request-scoped in-process cache of validated image bytes.
 * Validated Buffers stay private inside this module so callers cannot mutate
 * bytes or metadata after validation. Never cross an HTTP trust boundary.
 */
export function createValidatedImageCache() {
  const store = new Map();
  const handle = Object.freeze({
    get size() { return store.size; },
    decodeDataUrl(url) {
      const existing = lookupValidatedCache(handle, url);
      if (existing) {
        return { mimeType: existing.mimeType, width: existing.width, height: existing.height, url: existing.url };
      }
      const record = storeValidatedImageRecord(store, url, decodeImageDataUrl(url));
      return { mimeType: record.mimeType, width: record.width, height: record.height, url: record.url };
    },
    encodeBytes(data, mimeType) {
      if (!Buffer.isBuffer(data) || !data.length) fail('INVALID_IMAGE_BYTES');
      // Copy caller Buffer before validating so later caller mutations cannot alter stored bytes.
      const ownBytes = Buffer.from(data);
      const decoded = decodeImageBytes(ownBytes, mimeType);
      const canonicalBytes = decoded.data;
      const url = `data:${decoded.mimeType};base64,${canonicalBytes.toString('base64')}`;
      if (Buffer.byteLength(url) > MAX_IMAGE_URL_BYTES) fail('IMAGE_TOO_LARGE', 413);
      const record = Object.freeze({
        mimeType: decoded.mimeType,
        data: canonicalBytes,
        width: decoded.width,
        height: decoded.height,
        url,
      });
      store.set(url, record);
      return { mimeType: record.mimeType, width: record.width, height: record.height, url };
    },
    encodeDocumentBytes(data, mimeType = 'application/pdf') {
      if (!Buffer.isBuffer(data) || !data.length) fail('INVALID_MEDIA_BYTES');
      const ownBytes = Buffer.from(data);
      const decoded = decodeMediaBytes(ownBytes, mimeType);
      if (decoded.kind !== 'document') fail('UNSUPPORTED_DOCUMENT_FORMAT');
      const url = `data:${decoded.mimeType};base64,${ownBytes.toString('base64')}`;
      if (Buffer.byteLength(url) > MAX_IMAGE_URL_BYTES) fail('MEDIA_TOO_LARGE', 413);
      const record = Object.freeze({
        kind: 'document',
        mimeType: decoded.mimeType,
        data: ownBytes,
        url,
      });
      store.set(url, record);
      return { kind: 'document', mimeType: record.mimeType, url };
    },
    encodeAudioBytes(data, mimeType, format) {
      if (!Buffer.isBuffer(data) || !data.length) fail('INVALID_MEDIA_BYTES');
      const ownBytes = Buffer.from(data);
      const decoded = decodeMediaBytes(ownBytes, mimeType);
      if (decoded.kind !== 'audio') fail('UNSUPPORTED_AUDIO_FORMAT');
      const b64 = ownBytes.toString('base64');
      const cacheKey = `data:${decoded.mimeType};base64,${b64}`;
      if (Buffer.byteLength(cacheKey) > MAX_IMAGE_URL_BYTES) fail('MEDIA_TOO_LARGE', 413);
      const record = Object.freeze({ kind: 'audio', mimeType: decoded.mimeType, data: ownBytes, url: cacheKey });
      store.set(cacheKey, record);
      return { kind: 'audio', mimeType: record.mimeType, format: format || AUDIO_MIME_FORMATS[decoded.mimeType] || 'mp3', base64: b64 };
    },
    encodeVideoBytes(data, mimeType) {
      if (!Buffer.isBuffer(data) || !data.length) fail('INVALID_MEDIA_BYTES');
      const ownBytes = Buffer.from(data);
      const decoded = decodeMediaBytes(ownBytes, mimeType);
      if (decoded.kind !== 'video') fail('UNSUPPORTED_VIDEO_FORMAT');
      const url = `data:${decoded.mimeType};base64,${ownBytes.toString('base64')}`;
      if (Buffer.byteLength(url) > MAX_IMAGE_URL_BYTES) fail('MEDIA_TOO_LARGE', 413);
      const record = Object.freeze({ kind: 'video', mimeType: decoded.mimeType, data: ownBytes, url });
      store.set(url, record);
      return { kind: 'video', mimeType: record.mimeType, url };
    },
  });
  validatedImageCaches.set(handle, store);
  return handle;
}

/** Inline decoder only; remote downloads separately reuse decodeImageBytes. */
export function decodeImageDataUrl(url) {
  if (typeof url !== 'string') fail('INVALID_IMAGE_URL');
  if (!url.startsWith('data:')) fail('UNSUPPORTED_IMAGE_URL');
  if (Buffer.byteLength(url) > MAX_IMAGE_URL_BYTES) fail('IMAGE_TOO_LARGE', 413);
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]*={0,2})$/i.exec(url);
  if (!match || !SUPPORTED_IMAGE_MIME_SET.has(match[1].toLowerCase()) || !hasCanonicalBase64Tail(match[2])) fail('INVALID_IMAGE_DATA_URL');
  const b64 = match[2];
  const pad = b64.charCodeAt(b64.length - 1) === 61 ? (b64.charCodeAt(b64.length - 2) === 61 ? 2 : 1) : 0;
  const mimeType = match[1].toLowerCase(), data = Buffer.from(b64, 'base64');
  if (!data.length || data.length !== (b64.length / 4) * 3 - pad) fail('INVALID_IMAGE_DATA_URL');
  const decoded = decodeImageBytes(data, mimeType);
  const canonicalB64 = decoded.data.length === data.length ? b64 : decoded.data.toString('base64');
  return { ...decoded, url: `data:${mimeType};base64,${canonicalB64}` };
}
export function decodeImageBytes(data, mimeType) {
  if (!Buffer.isBuffer(data) || !data.length) fail('INVALID_IMAGE_BYTES');
  if (data.length > MAX_IMAGE_BYTES) fail('IMAGE_TOO_LARGE', 413);
  const [width, height, canonicalEnd] = dimensions(data, mimeType);
  if (!width || !height || width > 32768 || height > 32768 || width * height > MAX_PIXELS) fail('IMAGE_DIMENSIONS_TOO_LARGE', 413);
  const canonicalData = canonicalEnd < data.length ? Buffer.from(data.subarray(0, canonicalEnd)) : data;
  return { kind: 'image', mimeType, data: canonicalData, width, height };
}
export function decodeMediaBytes(data, mimeType) {
  if (!Buffer.isBuffer(data) || !data.length) fail('INVALID_MEDIA_BYTES');
  if (data.length > MAX_IMAGE_BYTES) fail('MEDIA_TOO_LARGE', 413);
  const kind = attachmentKindForMime(mimeType);
  if (kind !== 'audio' && kind !== 'video' && kind !== 'document') fail('UNSUPPORTED_MEDIA_FORMAT');
  validateMediaContainer(data, mimeType);
  return { kind, mimeType, data };
}
export function decodeAudioInput(inputAudio, decodedCache) {
  if (!inputAudio || typeof inputAudio !== 'object' || Array.isArray(inputAudio)) fail('INVALID_AUDIO_DATA');
  const rawFormat = typeof inputAudio.format === 'string' && inputAudio.format === inputAudio.format.trim() ? inputAudio.format.toLowerCase() : '';
  const mimeType = Object.hasOwn(AUDIO_FORMAT_MIMES, rawFormat) ? AUDIO_FORMAT_MIMES[rawFormat] : null;
  if (!mimeType) fail('UNSUPPORTED_AUDIO_FORMAT');
  const b64 = inputAudio.data;
  if (typeof b64 !== 'string' || !b64.length || b64.startsWith('data:')) fail('INVALID_AUDIO_DATA');
  const cacheKey = `data:${mimeType};base64,${b64}`;
  const cached = lookupValidatedCache(decodedCache, cacheKey, 'audio');
  if (cached && cached.mimeType === mimeType) {
    return { kind: 'audio', mimeType, format: rawFormat, data: cached.data, base64: b64 };
  }
  const bytes = decodeStrictBase64(b64, 'INVALID_AUDIO_DATA', 'MEDIA_TOO_LARGE');
  const decoded = decodeMediaBytes(bytes, mimeType);
  const store = decodedCache && typeof decodedCache === 'object' ? validatedImageCaches.get(decodedCache) : undefined;
  if (store) {
    const record = Object.freeze({ kind: 'audio', mimeType: decoded.mimeType, data: decoded.data, url: cacheKey });
    store.set(cacheKey, record);
  }
  return { kind: 'audio', mimeType: decoded.mimeType, format: rawFormat, data: decoded.data, base64: b64 };
}
export function normalizeAudioInput(inputAudio, decodedCache) {
  const decoded = decodeAudioInput(inputAudio, decodedCache);
  return { data: decoded.base64, format: decoded.format };
}
export function decodeVideoDataUrl(url, decodedCache) {
  if (typeof url !== 'string') fail('INVALID_VIDEO_URL');
  if (!url.startsWith('data:')) fail('UNSUPPORTED_VIDEO_URL');
  if (Buffer.byteLength(url) > MAX_IMAGE_URL_BYTES) fail('MEDIA_TOO_LARGE', 413);
  const cached = lookupValidatedCache(decodedCache, url, 'video');
  if (cached) {
    return { kind: 'video', mimeType: cached.mimeType, data: cached.data, url: cached.url };
  }
  const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(url);
  if (!match) fail('INVALID_VIDEO_DATA_URL');
  const rawMime = match[1].toLowerCase();
  const mimeType = Object.hasOwn(VIDEO_MIME_ALIASES, rawMime) ? VIDEO_MIME_ALIASES[rawMime] : null;
  if (!mimeType) fail('UNSUPPORTED_VIDEO_FORMAT');
  const b64 = match[2];
  const canonicalUrl = `data:${mimeType};base64,${b64}`;
  const canonicalCached = canonicalUrl !== url ? lookupValidatedCache(decodedCache, canonicalUrl, 'video') : null;
  if (canonicalCached) {
    return { kind: 'video', mimeType: canonicalCached.mimeType, data: canonicalCached.data, url: canonicalCached.url };
  }
  const bytes = decodeStrictBase64(b64, 'INVALID_VIDEO_DATA_URL', 'MEDIA_TOO_LARGE');
  const decoded = decodeMediaBytes(bytes, mimeType);
  const store = decodedCache && typeof decodedCache === 'object' ? validatedImageCaches.get(decodedCache) : undefined;
  if (store) {
    const record = Object.freeze({ kind: 'video', mimeType: decoded.mimeType, data: decoded.data, url: canonicalUrl });
    if (url.length === canonicalUrl.length) store.set(url, record);
    store.set(canonicalUrl, record);
  }
  return { kind: 'video', mimeType: decoded.mimeType, data: decoded.data, url: canonicalUrl };
}
export function normalizeVideoUrl(url, decodedCache) {
  return decodeVideoDataUrl(url, decodedCache).url;
}
export function decodeDocumentDataUrl(url, decodedCache) {
  if (typeof url !== 'string') fail('INVALID_DOCUMENT_URL');
  if (!url.startsWith('data:')) fail('UNSUPPORTED_DOCUMENT_URL');
  if (Buffer.byteLength(url) > MAX_IMAGE_URL_BYTES) fail('MEDIA_TOO_LARGE', 413);
  const cached = lookupValidatedCache(decodedCache, url, 'document');
  if (cached) {
    return { kind: 'document', mimeType: cached.mimeType, data: cached.data, url: cached.url };
  }
  const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(url);
  if (!match) fail('INVALID_DOCUMENT_DATA_URL');
  const mimeType = match[1].toLowerCase();
  if (!SUPPORTED_DOCUMENT_MIME_SET.has(mimeType)) fail('UNSUPPORTED_DOCUMENT_FORMAT');
  const b64 = match[2];
  const canonicalUrl = `data:${mimeType};base64,${b64}`;
  const canonicalCached = canonicalUrl !== url ? lookupValidatedCache(decodedCache, canonicalUrl, 'document') : null;
  if (canonicalCached) {
    return { kind: 'document', mimeType: canonicalCached.mimeType, data: canonicalCached.data, url: canonicalCached.url };
  }
  const bytes = decodeStrictBase64(b64, 'INVALID_DOCUMENT_DATA_URL', 'MEDIA_TOO_LARGE');
  const decoded = decodeMediaBytes(bytes, mimeType);
  const store = decodedCache && typeof decodedCache === 'object' ? validatedImageCaches.get(decodedCache) : undefined;
  if (store) {
    const record = Object.freeze({ kind: 'document', mimeType: decoded.mimeType, data: decoded.data, url: canonicalUrl });
    if (url.length === canonicalUrl.length) store.set(url, record);
    store.set(canonicalUrl, record);
  }
  return { kind: 'document', mimeType: decoded.mimeType, data: decoded.data, url: canonicalUrl };
}
export function normalizeDocumentFile(file, decodedCache) {
  if (!file || typeof file !== 'object' || Array.isArray(file)) fail('INVALID_DOCUMENT_URL');
  const decoded = decodeDocumentDataUrl(file.file_data, decodedCache);
  let filename;
  if (file.filename !== undefined) {
    if (
      typeof file.filename !== 'string' ||
      !file.filename.trim() ||
      Buffer.byteLength(file.filename, 'utf8') > 255 ||
      /[\x00-\x1f\x7f]/u.test(file.filename) ||
      !file.filename.isWellFormed()
    ) {
      fail('INVALID_DOCUMENT_FILENAME');
    }
    filename = file.filename.trim();
  }
  return { file_data: decoded.url, ...(filename ? { filename } : {}) };
}
const SUPPORTED_IMAGE_DETAIL_SET = new Set(['auto', 'high', 'low']);
export function isSupportedImageDetail(detail) {
  return detail === undefined || SUPPORTED_IMAGE_DETAIL_SET.has(detail);
}
export function normalizeImageUrl(url, detail, decodedCache) {
  if (!isSupportedImageDetail(detail)) fail('UNSUPPORTED_IMAGE_DETAIL');
  if (typeof url === 'string' && /^https?:/i.test(url)) return parseRemoteImageUrl(url).href;
  const cached = lookupValidatedCache(decodedCache, url);
  if (cached) return cached.url;
  const store = decodedCache && typeof decodedCache === 'object' ? validatedImageCaches.get(decodedCache) : undefined;
  const decoded = decodeImageDataUrl(url);
  if (store) storeValidatedImageRecord(store, url, decoded);
  return decoded.url;
}
export function resolveMaxImages(maxImages) {
  if (maxImages === undefined || maxImages === null || maxImages === 0) return MAX_IMAGES;
  if (!Number.isSafeInteger(maxImages) || maxImages < 1 || maxImages > MAX_IMAGES) {
    throw new RangeError(`Invalid maxImages: expected integer 0..${MAX_IMAGES}`);
  }
  return maxImages;
}
export function formatAttachmentMarker(kind, mimeType, index) {
  const extension = (typeof mimeType === 'string' && Object.hasOwn(NATIVE_ATTACHMENT_EXTENSIONS, mimeType))
    ? NATIVE_ATTACHMENT_EXTENSIONS[mimeType]
    : kind;
  return `\n[Attached user ${kind} ${index}: ${kind}-${index}.${extension}]\n`;
}
export function collectImageInputs(messages, resolvedImages, decodedCache, maxImages = MAX_IMAGES) {
  const limit = resolveMaxImages(maxImages);
  let total = 0;
  const images = [], messageAttachmentRanges = [];
  const transcript = messages.map(message => {
    const start = images.length;
    if (!Array.isArray(message.content)) {
      messageAttachmentRanges.push({ start, count: 0 });
      return message;
    }
    const content = message.content.map(part => {
      if (part.type === 'text') return part.text;
      if (part.type !== 'image_url' && part.type !== 'input_audio' && part.type !== 'video_url' && part.type !== 'file') fail('UNSUPPORTED_CONTENT_TYPE');
      if (message.role !== 'user') fail(part.type === 'image_url' ? 'UNSUPPORTED_IMAGE_ROLE' : 'UNSUPPORTED_MEDIA_ROLE');
      if (images.length >= limit) fail('IMAGE_COUNT_EXCEEDED', 413);
      let decoded;
      if (resolvedImages) {
        decoded = resolvedImages[images.length];
      } else if (part.type === 'image_url') {
        const url = part.image_url?.url;
        decoded = /^https?:/i.test(url) ? { kind: 'image', url: parseRemoteImageUrl(url).href } : (lookupValidatedCache(decodedCache, url) ?? decodeImageDataUrl(url));
      } else if (part.type === 'input_audio') {
        decoded = decodeAudioInput(part.input_audio, decodedCache);
      } else if (part.type === 'video_url') {
        decoded = decodeVideoDataUrl(part.video_url?.url, decodedCache);
      } else {
        decoded = decodeDocumentDataUrl(part.file?.file_data, decodedCache);
      }
      const { data, mimeType, width, height } = decoded;
      const kind = decoded.kind ?? attachmentKindForMime(mimeType) ?? 'image';
      if ((total += (data?.length ?? 0)) > MAX_TOTAL_IMAGE_BYTES) fail('IMAGES_TOO_LARGE', 413);
      images.push(data ? { kind, data, mimeType, ...(width !== undefined ? { width, height } : {}) } : { kind, ...decoded });
      return formatAttachmentMarker(kind, mimeType, images.length);
    }).join('');
    messageAttachmentRanges.push({ start, count: images.length - start });
    return { ...message, content };
  });
  return { messages: transcript, images, messageAttachmentRanges };
}
