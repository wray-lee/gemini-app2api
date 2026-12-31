import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { NATIVE_ATTACHMENT_EXTENSIONS } from '../../native-wire/robin-current.mjs';
import {
  decodeDocumentDataUrl,
  decodeImageBytes,
  decodeImageDataUrl,
  decodeMediaBytes,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
} from '../../src/image-input.mjs';
import { MAX_MCP_TOOL_IMAGES, parseInlineFileDataUrl } from '../../src/gateway/mcp-core.mjs';

const OOXML_EXT_MIMES = Object.freeze({
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
});
const TEXT_EXT_MIMES = Object.freeze({
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
});
const ARCHIVE_EXTS = new Set(['.zip', '.jar', '.apk']);
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

function ftypMajorBrand(bytes) {
  if (bytes.length < 16 || bytes.toString('latin1', 4, 8) !== 'ftyp') return null;
  const boxSize = bytes.readUInt32BE(0);
  const brandOffset = boxSize === 1 ? 16 : 8;
  return bytes.length >= brandOffset + 4 ? bytes.toString('latin1', brandOffset, brandOffset + 4) : null;
}

export function classifyLocalFileBytes(bytes, filePath = '') {
  const ext = path.extname(filePath || '').toLowerCase();
  if (ARCHIVE_EXTS.has(ext)) {
    throw Object.assign(
      new Error('ZIP archives are not unpacked automatically; extract the needed files and pass them individually.'),
      { code: 'UNSUPPORTED_MEDIA_FORMAT' },
    );
  }
  // 1. Images
  if (
    (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) ||
    (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) ||
    (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') ||
    (bytes.length >= 6 && (bytes.toString('latin1', 0, 6) === 'GIF87a' || bytes.toString('latin1', 0, 6) === 'GIF89a'))
  ) {
    return { kind: 'image', mimeType: detectImageMime(bytes, filePath) };
  }
  // 2. PDF
  if (bytes.length >= 5 && /%PDF-[12]\.[0-7]/.test(bytes.toString('latin1', 0, Math.min(bytes.length, 1024)))) {
    return { kind: 'document', mimeType: 'application/pdf' };
  }
  // 3. Office OOXML (require explicit .docx/.xlsx/.pptx extension on ZIP magic; fail closed on raw ZIP)
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50) {
    if (Object.hasOwn(OOXML_EXT_MIMES, ext)) {
      return { kind: 'document', mimeType: OOXML_EXT_MIMES[ext] };
    }
    throw Object.assign(
      new Error('ZIP archives are not unpacked automatically; extract the needed files (or use .docx/.xlsx/.pptx extension for Office files).'),
      { code: 'UNSUPPORTED_MEDIA_FORMAT' },
    );
  }
  // 4. Audio (must check M4A/M4B/M4P ftyp brands BEFORE video/mp4!)
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE') {
    return { kind: 'audio', mimeType: 'audio/wav', format: 'wav' };
  }
  if (bytes.length >= 4 && bytes.toString('latin1', 0, 4) === 'fLaC') {
    return { kind: 'audio', mimeType: 'audio/flac', format: 'flac' };
  }
  if (bytes.length >= 4 && bytes.toString('latin1', 0, 4) === 'OggS') {
    return { kind: 'audio', mimeType: 'audio/ogg', format: ext === '.opus' ? 'opus' : 'ogg' };
  }
  const brand = ftypMajorBrand(bytes);
  if (brand === 'M4A ' || brand === 'M4B ' || brand === 'M4P ' || (brand && ext === '.m4a')) {
    return { kind: 'audio', mimeType: 'audio/mp4', format: 'm4a' };
  }
  if (
    (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
    (ext === '.mp3' && bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
  ) {
    return { kind: 'audio', mimeType: 'audio/mpeg', format: 'mp3' };
  }
  if (
    (bytes.length >= 4 && bytes.toString('latin1', 0, 4) === 'ADIF') ||
    (ext === '.aac' && bytes.length >= 7 && bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0)
  ) {
    return { kind: 'audio', mimeType: 'audio/aac', format: 'aac' };
  }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3 && ext === '.weba') {
    return { kind: 'audio', mimeType: 'audio/webm', format: 'webm' };
  }
  // 5. Video (including ftyp-less QuickTime .mov atoms accepted by validateMediaContainer)
  const qtAtom = bytes.length >= 12 ? bytes.toString('latin1', 4, 8) : '';
  const isQuickTimeAtom = ext === '.mov' && ['moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(qtAtom);
  if (
    brand !== null ||
    isQuickTimeAtom ||
    (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) ||
    (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && (bytes[3] === 0xba || bytes[3] === 0xb3 || bytes[3] === 0xbb)) ||
    (bytes.length >= 192 && bytes[0] === 0x47 && bytes[188] === 0x47)
  ) {
    return { kind: 'video', mimeType: detectVideoMime(bytes, filePath) };
  }
  // 6. UTF-8 text / code
  if (!bytes.includes(0)) {
    try {
      strictUtf8.decode(bytes);
      const mimeType = Object.hasOwn(TEXT_EXT_MIMES, ext) ? TEXT_EXT_MIMES[ext] : 'text/plain';
      return { kind: 'document', mimeType, isText: true };
    } catch {
      throw Object.assign(
        new Error(`File is not valid UTF-8 text (unsupported binary file format ${ext || 'unknown'}); supported: PNG/JPEG/WebP/GIF, PDF, Office (.docx/.xlsx/.pptx), UTF-8 text/code, audio, and video.`),
        { code: 'UNSUPPORTED_MEDIA_FORMAT' },
      );
    }
  }
  throw Object.assign(
    new Error(`Unsupported binary file format (${ext || 'unknown'}); supported: PNG/JPEG/WebP/GIF, PDF, Office (.docx/.xlsx/.pptx), UTF-8 text/code, audio, and video.`),
    { code: 'UNSUPPORTED_MEDIA_FORMAT' },
  );
}

export function detectVideoMime(bytes, filePath) {
  const brand = ftypMajorBrand(bytes);
  if (brand !== null) {
    return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return 'video/webm';
  }
  if (
    (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && (bytes[3] === 0xba || bytes[3] === 0xb3 || bytes[3] === 0xbb)) ||
    (bytes.length >= 192 && bytes[0] === 0x47 && bytes[188] === 0x47)
  ) {
    return 'video/mpeg';
  }
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext === '.mp4') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.mpeg' || ext === '.mpg') return 'video/mpeg';
  throw Object.assign(new Error('Unsupported video format; only MP4, WebM, MOV, and MPEG are supported.'), {
    code: 'UNSUPPORTED_VIDEO_FORMAT',
  });
}

export function detectImageMime(bytes, filePath) {
  if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 6 &&
    (bytes.toString('latin1', 0, 6) === 'GIF87a' || bytes.toString('latin1', 0, 6) === 'GIF89a')
  ) {
    return 'image/gif';
  }
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  throw Object.assign(new Error('Unsupported image format; only PNG, JPEG, WebP, and GIF are supported.'), {
    code: 'UNSUPPORTED_IMAGE_FORMAT',
  });
}

export function readLocalImageBounded(filePath, byteBudget = null) {
  const resolved = path.resolve(filePath);
  // Use O_NONBLOCK alongside O_NOFOLLOW so a FIFO path cannot stall the event loop before fstatSync rejects it.
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = fs.openSync(resolved, flags);
  } catch (err) {
    throw Object.assign(new Error(`Image file not found or symlink refused: ${filePath}`), {
      code: 'INVALID_IMAGE_PATH',
      cause: err,
    });
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw Object.assign(new Error(`Image path is not a regular file: ${filePath}`), {
        code: 'INVALID_IMAGE_PATH',
      });
    }
    if (stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) {
      throw Object.assign(new Error(`Image file size must be between 1 byte and ${MAX_IMAGE_BYTES} bytes`), {
        code: 'IMAGE_TOO_LARGE',
      });
    }
    if (byteBudget && byteBudget.usedBytes + stat.size > byteBudget.maxTotalBytes) {
      throw Object.assign(
        new Error(`Total attachments size exceeds maximum budget (${byteBudget.maxTotalBytes} bytes)`),
        { code: 'IMAGES_TOO_LARGE', status: 413 },
      );
    }
    // Bounded read directly from the validated fd to prevent TOCTOU swaps/growth.
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_IMAGE_BYTES) {
        throw Object.assign(new Error(`Image file exceeds maximum size (${MAX_IMAGE_BYTES} bytes)`), {
          code: 'IMAGE_TOO_LARGE',
        });
      }
      if (byteBudget && byteBudget.usedBytes + total > byteBudget.maxTotalBytes) {
        throw Object.assign(
          new Error(`Total attachments size exceeds maximum budget (${byteBudget.maxTotalBytes} bytes)`),
          { code: 'IMAGES_TOO_LARGE', status: 413 },
        );
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    if (total === 0) {
      throw Object.assign(new Error('Image file is empty'), { code: 'INVALID_IMAGE_BYTES' });
    }
    return Buffer.concat(chunks, total);
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

export async function readLocalImageBoundedAsync(filePath, byteBudget = null) {
  const resolved = path.resolve(filePath);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let handle;
  try {
    handle = await fs.promises.open(resolved, flags);
  } catch (err) {
    throw Object.assign(new Error(`Image file not found or symlink refused: ${filePath}`), {
      code: 'INVALID_IMAGE_PATH',
      cause: err,
    });
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw Object.assign(new Error(`Image path is not a regular file: ${filePath}`), {
        code: 'INVALID_IMAGE_PATH',
      });
    }
    if (stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) {
      throw Object.assign(new Error(`Image file size must be between 1 byte and ${MAX_IMAGE_BYTES} bytes`), {
        code: 'IMAGE_TOO_LARGE',
      });
    }
    if (byteBudget && byteBudget.usedBytes + stat.size > byteBudget.maxTotalBytes) {
      throw Object.assign(
        new Error(`Total attachments size exceeds maximum budget (${byteBudget.maxTotalBytes} bytes)`),
        { code: 'IMAGES_TOO_LARGE', status: 413 },
      );
    }
    // Bounded read directly from the validated FileHandle to prevent TOCTOU swaps/growth.
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_IMAGE_BYTES) {
        throw Object.assign(new Error(`Image file exceeds maximum size (${MAX_IMAGE_BYTES} bytes)`), {
          code: 'IMAGE_TOO_LARGE',
        });
      }
      if (byteBudget && byteBudget.usedBytes + total > byteBudget.maxTotalBytes) {
        throw Object.assign(
          new Error(`Total attachments size exceeds maximum budget (${byteBudget.maxTotalBytes} bytes)`),
          { code: 'IMAGES_TOO_LARGE', status: 413 },
        );
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    if (total === 0) {
      throw Object.assign(new Error('Image file is empty'), { code: 'INVALID_IMAGE_BYTES' });
    }
    return Buffer.concat(chunks, total);
  } finally {
    try {
      await handle.close();
    } catch {}
  }
}

export function validateImageEntryList(images, { maxImages = MAX_MCP_TOOL_IMAGES } = {}) {
  if (images === undefined) return null;
  if (!Array.isArray(images)) {
    throw Object.assign(new Error('`images` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (images.length > maxImages) {
    throw Object.assign(new Error(`Too many images (max ${maxImages})`), { code: 'IMAGE_COUNT_EXCEEDED' });
  }
  return images;
}

export function parseImageEntry(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw Object.assign(new Error('Each image entry must be an object with `path` or `url`'), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  const hasPath = typeof item.path === 'string' && item.path.trim().length > 0;
  const hasUrl = typeof item.url === 'string' && item.url.trim().length > 0;
  if (hasPath === hasUrl) {
    throw Object.assign(new Error('Each image entry must specify exactly one of `path` or `url`'), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  return hasUrl ? { kind: 'url', value: item.url.trim() } : { kind: 'path', value: item.path.trim() };
}

export function createAttachmentByteBudget(maxTotalBytes = MAX_TOTAL_IMAGE_BYTES) {
  return { usedBytes: 0, maxTotalBytes };
}

export function consumeAttachmentBytes(budget, bytes, label = 'attachments') {
  if (!budget) return;
  budget.usedBytes += bytes;
  if (budget.usedBytes > budget.maxTotalBytes) {
    throw Object.assign(
      new Error(`Total ${label} size exceeds maximum budget (${budget.maxTotalBytes} bytes)`),
      { code: 'IMAGES_TOO_LARGE', status: 413 },
    );
  }
}

export function loadLocalOrInlineImageParts(images, { imageCache, byteBudget } = {}) {
  const list = validateImageEntryList(images);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts = [];
  for (const item of list) {
    const entry = parseImageEntry(item);
    if (entry.kind === 'url') {
      const decoded = decodeImageDataUrl(entry.value);
      consumeAttachmentBytes(budget, decoded.data.length);
      const url = imageCache ? imageCache.decodeDataUrl(decoded.url).url : decoded.url;
      parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
      continue;
    }
    const bytes = readLocalImageBounded(entry.value, budget);
    consumeAttachmentBytes(budget, bytes.length);
    const mimeType = detectImageMime(bytes, entry.value);
    const url = imageCache
      ? imageCache.encodeBytes(bytes, mimeType).url
      : `data:${mimeType};base64,${decodeImageBytes(bytes, mimeType).data.toString('base64')}`;
    parts.push({
      type: 'image_url',
      image_url: { url, detail: 'auto' },
    });
  }
  return parts;
}

export async function loadLocalOrInlineImagePartsAsync(images, { imageCache, byteBudget } = {}) {
  const list = validateImageEntryList(images);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts = [];
  for (const item of list) {
    const entry = parseImageEntry(item);
    if (entry.kind === 'url') {
      const decoded = decodeImageDataUrl(entry.value);
      consumeAttachmentBytes(budget, decoded.data.length);
      const url = imageCache ? imageCache.decodeDataUrl(decoded.url).url : decoded.url;
      parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
      continue;
    }
    const bytes = await readLocalImageBoundedAsync(entry.value, budget);
    consumeAttachmentBytes(budget, bytes.length);
    const mimeType = detectImageMime(bytes, entry.value);
    const url = imageCache
      ? imageCache.encodeBytes(bytes, mimeType).url
      : `data:${mimeType};base64,${decodeImageBytes(bytes, mimeType).data.toString('base64')}`;
    parts.push({
      type: 'image_url',
      image_url: { url, detail: 'auto' },
    });
  }
  return parts;
}

export function validateDocumentEntryList(documents, { maxDocuments = MAX_MCP_TOOL_IMAGES } = {}) {
  if (documents === undefined) return null;
  if (!Array.isArray(documents)) {
    throw Object.assign(new Error('`documents` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (documents.length > maxDocuments) {
    throw Object.assign(new Error(`Too many documents (max ${maxDocuments})`), { code: 'IMAGE_COUNT_EXCEEDED' });
  }
  return documents;
}

export function parseDocumentEntry(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw Object.assign(new Error('Each document entry must be an object with `path` or `url`'), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  const hasPath = typeof item.path === 'string' && item.path.trim().length > 0;
  const hasUrl = typeof item.url === 'string' && item.url.trim().length > 0;
  if (hasPath === hasUrl) {
    throw Object.assign(new Error('Each document entry must specify exactly one of `path` or `url`'), {
      code: 'INVALID_ARGUMENTS',
    });
  }
  return hasUrl ? { kind: 'url', value: item.url.trim() } : { kind: 'path', value: item.path.trim() };
}

export function loadLocalOrInlineDocumentParts(documents, { imageCache, byteBudget } = {}) {
  const list = validateDocumentEntryList(documents);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts = [];
  for (const item of list) {
    const entry = parseDocumentEntry(item);
    if (entry.kind === 'url') {
      const decoded = decodeDocumentDataUrl(entry.value, imageCache);
      consumeAttachmentBytes(budget, decoded.data.length);
      parts.push({ type: 'file', file: { file_data: decoded.url } });
      continue;
    }
    const bytes = readLocalImageBounded(entry.value, budget);
    consumeAttachmentBytes(budget, bytes.length);
    const classified = classifyLocalFileBytes(bytes, entry.value);
    if (classified.kind !== 'document') {
      throw Object.assign(new Error(`Unsupported document format (${classified.mimeType}); pass media via \`files\`.`), {
        code: 'UNSUPPORTED_DOCUMENT_FORMAT',
      });
    }
    const url = imageCache
      ? imageCache.encodeDocumentBytes(bytes, classified.mimeType).url
      : (decodeMediaBytes(bytes, classified.mimeType), `data:${classified.mimeType};base64,${bytes.toString('base64')}`);
    parts.push({ type: 'file', file: { file_data: url } });
  }
  return parts;
}

export async function loadLocalOrInlineDocumentPartsAsync(documents, { imageCache, byteBudget } = {}) {
  const list = validateDocumentEntryList(documents);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts = [];
  for (const item of list) {
    const entry = parseDocumentEntry(item);
    if (entry.kind === 'url') {
      const decoded = decodeDocumentDataUrl(entry.value, imageCache);
      consumeAttachmentBytes(budget, decoded.data.length);
      parts.push({ type: 'file', file: { file_data: decoded.url } });
      continue;
    }
    const bytes = await readLocalImageBoundedAsync(entry.value, budget);
    consumeAttachmentBytes(budget, bytes.length);
    const classified = classifyLocalFileBytes(bytes, entry.value);
    if (classified.kind !== 'document') {
      throw Object.assign(new Error(`Unsupported document format (${classified.mimeType}); pass media via \`files\`.`), {
        code: 'UNSUPPORTED_DOCUMENT_FORMAT',
      });
    }
    const url = imageCache
      ? imageCache.encodeDocumentBytes(bytes, classified.mimeType).url
      : (decodeMediaBytes(bytes, classified.mimeType), `data:${classified.mimeType};base64,${bytes.toString('base64')}`);
    parts.push({ type: 'file', file: { file_data: url } });
  }
  return parts;
}

export function validateFileEntryList(files, { maxFiles = MAX_MCP_TOOL_IMAGES } = {}) {
  if (files === undefined) return null;
  if (!Array.isArray(files)) {
    throw Object.assign(new Error('`files` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (files.length > maxFiles) {
    throw Object.assign(new Error(`Too many files (max ${maxFiles})`), { code: 'IMAGE_COUNT_EXCEEDED' });
  }
  return files;
}

function encodeClassifiedLocalFilePart(bytes, classified, imageCache) {
  if (classified.kind === 'image') {
    const url = imageCache
      ? imageCache.encodeBytes(bytes, classified.mimeType).url
      : `data:${classified.mimeType};base64,${decodeImageBytes(bytes, classified.mimeType).data.toString('base64')}`;
    return { type: 'image_url', image_url: { url, detail: 'auto' } };
  }
  if (classified.kind === 'video') {
    const url = imageCache
      ? imageCache.encodeVideoBytes(bytes, classified.mimeType).url
      : (decodeMediaBytes(bytes, classified.mimeType), `data:${classified.mimeType};base64,${bytes.toString('base64')}`);
    return { type: 'video_url', video_url: { url } };
  }
  if (classified.kind === 'audio') {
    const encoded = imageCache
      ? imageCache.encodeAudioBytes(bytes, classified.mimeType, classified.format)
      : (decodeMediaBytes(bytes, classified.mimeType), { base64: bytes.toString('base64'), format: classified.format });
    return { type: 'input_audio', input_audio: { data: encoded.base64, format: encoded.format } };
  }
  const url = imageCache
    ? imageCache.encodeDocumentBytes(bytes, classified.mimeType).url
    : (decodeMediaBytes(bytes, classified.mimeType), `data:${classified.mimeType};base64,${bytes.toString('base64')}`);
  return { type: 'file', file: { file_data: url } };
}

export function loadLocalOrInlineFileParts(files, { imageCache, byteBudget } = {}) {
  const list = validateFileEntryList(files);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts = [];
  for (const item of list) {
    const entry = parseDocumentEntry(item);
    if (entry.kind === 'url') {
      const parsed = parseInlineFileDataUrl(entry.value, { validate: true, decodedCache: imageCache });
      consumeAttachmentBytes(budget, parsed.bytes);
      parts.push(parsed.part);
      continue;
    }
    const bytes = readLocalImageBounded(entry.value, budget);
    consumeAttachmentBytes(budget, bytes.length);
    const classified = classifyLocalFileBytes(bytes, entry.value);
    parts.push(encodeClassifiedLocalFilePart(bytes, classified, imageCache));
  }
  return parts;
}

export async function loadLocalOrInlineFilePartsAsync(files, { imageCache, byteBudget } = {}) {
  const list = validateFileEntryList(files);
  if (!list) return [];
  const budget = byteBudget ?? createAttachmentByteBudget();
  const parts = [];
  for (const item of list) {
    const entry = parseDocumentEntry(item);
    if (entry.kind === 'url') {
      const parsed = parseInlineFileDataUrl(entry.value, { validate: true, decodedCache: imageCache });
      consumeAttachmentBytes(budget, parsed.bytes);
      parts.push(parsed.part);
      continue;
    }
    const bytes = await readLocalImageBoundedAsync(entry.value, budget);
    consumeAttachmentBytes(budget, bytes.length);
    const classified = classifyLocalFileBytes(bytes, entry.value);
    parts.push(encodeClassifiedLocalFilePart(bytes, classified, imageCache));
  }
  return parts;
}

export async function loadReferenceImagesAsync(rawImages, maxImages, byteBudget = null) {
  if (rawImages === undefined) return undefined;
  const list = validateImageEntryList(rawImages, { maxImages });
  const budget = byteBudget ?? createAttachmentByteBudget();
  const loaded = [];
  for (const item of list) {
    const entry = parseImageEntry(item);
    if (entry.kind === 'url') {
      loaded.push(entry.value);
    } else {
      const bytes = await readLocalImageBoundedAsync(entry.value, budget);
      consumeAttachmentBytes(budget, bytes.length);
      const mimeType = detectImageMime(bytes, entry.value);
      loaded.push({ data: bytes, mimeType });
    }
  }
  return loaded;
}

export async function loadReferenceVideosAsync(rawVideos, maxVideos = 1, byteBudget = null) {
  if (rawVideos === undefined) return undefined;
  if (!Array.isArray(rawVideos)) {
    throw Object.assign(new Error('`videos` must be an array'), { code: 'INVALID_ARGUMENTS' });
  }
  if (rawVideos.length > maxVideos) {
    throw Object.assign(new Error(`Too many reference videos (max ${maxVideos})`), {
      code: 'VIDEO_COUNT_EXCEEDED',
      status: 413,
    });
  }
  const budget = byteBudget ?? createAttachmentByteBudget();
  const loaded = [];
  for (const item of rawVideos) {
    const entry = parseImageEntry(item);
    if (entry.kind === 'url') {
      loaded.push(entry.value);
    } else {
      const bytes = await readLocalImageBoundedAsync(entry.value, budget);
      consumeAttachmentBytes(budget, bytes.length);
      const mimeType = detectVideoMime(bytes, entry.value);
      loaded.push({ data: bytes, mimeType });
    }
  }
  return loaded;
}

export function preflightGeneratedImageOutputPath(requestedPath, baseDir = process.cwd()) {
  if (!requestedPath) return null;
  if (typeof requestedPath !== 'string' || requestedPath.includes('\0')) {
    throw Object.assign(new Error('Invalid `output_path`: contains NUL byte'), { code: 'INVALID_OUTPUT_PATH' });
  }
  const targetPath = path.resolve(baseDir, requestedPath);
  const existing = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing) {
    throw Object.assign(
      new Error(`Refusing to overwrite existing file at ${targetPath}; choose a new output_path.`),
      { code: 'OUTPUT_FILE_EXISTS' },
    );
  }
  return targetPath;
}

export async function saveGeneratedMediaFile(
  bytes,
  mimeType,
  requestedPath,
  defaultDir,
  {
    filenamePrefix = 'gemini-media',
    createDefaultDirMode = 0o700,
    baseDir = process.cwd(),
    mediaLabel = 'media',
    saveErrorCode = 'MEDIA_SAVE_FAILED',
  } = {},
) {
  const ext = NATIVE_ATTACHMENT_EXTENSIONS[mimeType] || 'bin';
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const nonBlock = fs.constants.O_NONBLOCK || 0;
  // Create-only semantics (O_EXCL) prevent truncating or overwriting existing files,
  // hard-linked files, symlinks, or blocking on special files like FIFOs.
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow | nonBlock;
  let targetPath;
  if (requestedPath) {
    if (requestedPath.includes('\0')) {
      throw Object.assign(new Error('Invalid `output_path`: contains NUL byte'), { code: 'INVALID_OUTPUT_PATH' });
    }
    targetPath = path.resolve(baseDir, requestedPath);
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  } else {
    await fs.promises.mkdir(defaultDir, { recursive: true, mode: createDefaultDirMode });
    const stamp = Date.now();
    const rand = crypto.randomBytes(4).toString('hex');
    targetPath = path.join(defaultDir, `${filenamePrefix}-${stamp}-${rand}.${ext}`);
  }
  let handle;
  try {
    handle = await fs.promises.open(targetPath, flags, 0o600);
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw Object.assign(new Error(`Output path is not a regular file: ${targetPath}`), {
        code: 'INVALID_OUTPUT_PATH',
      });
    }
    await handle.writeFile(bytes);
    return targetPath;
  } catch (err) {
    if (err?.code === 'INVALID_OUTPUT_PATH') throw err;
    if (err?.code === 'EEXIST') {
      throw Object.assign(
        new Error(`Refusing to overwrite existing file at ${targetPath}; choose a new output_path.`),
        { code: 'OUTPUT_FILE_EXISTS', cause: err },
      );
    }
    throw Object.assign(new Error(`Failed to save generated ${mediaLabel} to ${targetPath}: ${err?.message || err}`), {
      code: saveErrorCode,
      cause: err,
    });
  } finally {
    try {
      await handle?.close();
    } catch {}
  }
}

export async function saveGeneratedImageFile(
  bytes,
  mimeType,
  requestedPath,
  defaultDir,
  { filenamePrefix = 'gemini-img', createDefaultDirMode = 0o700, baseDir = process.cwd() } = {},
) {
  return await saveGeneratedMediaFile(bytes, mimeType, requestedPath, defaultDir, {
    filenamePrefix,
    createDefaultDirMode,
    baseDir,
    mediaLabel: 'image',
    saveErrorCode: 'IMAGE_SAVE_FAILED',
  });
}
