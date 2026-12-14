import type { ContentSource } from '../api/client';
import { ApiError, NetworkError } from '../api/errors';
import type { ViewerFile } from '../api/types';

/**
 * Explains why an image failed to display. `<img>` only reports "error", which
 * conflates expired sessions, missing files, network drops, mislabeled
 * content and undecodable images; we fetch the first bytes and work out which.
 */
export type ImageProblem =
  | { kind: 'unauthorized' }
  | { kind: 'missing' }
  | { kind: 'server'; status: number; requestId?: string }
  | { kind: 'network' }
  /** The bytes are not an image format browsers can show (e.g. HEIC renamed to .png). */
  | { kind: 'wrong-content'; actual: SniffedFormat | null }
  | { kind: 'too-large'; format: SniffedFormat; width: number; height: number }
  /** A supported format that still failed to decode: damaged, or an unusual variant. */
  | { kind: 'undecodable'; format: SniffedFormat; width?: number; height?: number };

export type SniffedFormat =
  | 'png' | 'jpeg' | 'gif' | 'webp' | 'avif' | 'bmp' | 'ico' | 'svg'
  | 'heic' | 'tiff' | 'pdf' | 'zip' | 'gzip' | 'html' | 'mp4';

/** Formats every mainstream browser renders in <img>. */
const BROWSER_IMAGE_FORMATS: ReadonlySet<SniffedFormat> = new Set(['png', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg']);

/** Above this many pixels, browsers commonly refuse to decode (memory limits). */
export const MAX_DISPLAY_PIXELS = 250_000_000;

/** Bytes fetched for diagnosis: enough to reach a JPEG's size header past typical EXIF data. */
export const DIAGNOSE_BYTES = 64 * 1024;

export const FORMAT_LABELS: Record<SniffedFormat, string> = {
  png: 'a PNG image', jpeg: 'a JPEG image', gif: 'a GIF image', webp: 'a WebP image', avif: 'an AVIF image',
  bmp: 'a BMP image', ico: 'an icon file', svg: 'an SVG image', heic: 'a HEIC/HEIF photo (the iPhone camera format)',
  tiff: 'a TIFF image', pdf: 'a PDF document', zip: 'a ZIP archive or Office document', gzip: 'a gzip archive',
  html: 'a web page (HTML)', mp4: 'a video (MP4/MOV)',
};

const ascii = (b: Uint8Array, start: number, len: number) => String.fromCharCode(...b.subarray(start, start + len));
const startsWith = (b: Uint8Array, sig: number[], offset = 0) => sig.every((v, i) => b[offset + i] === v);

export function sniffFormat(b: Uint8Array): SniffedFormat | null {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(b, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a') return 'gif';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return 'webp';
  if (ascii(b, 4, 4) === 'ftyp') {
    const brand = ascii(b, 8, 4);
    if (brand === 'avif' || brand === 'avis') return 'avif';
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) return 'heic';
    return 'mp4';
  }
  if (startsWith(b, [0x49, 0x49, 0x2a, 0x00]) || startsWith(b, [0x4d, 0x4d, 0x00, 0x2a])) return 'tiff';
  if (ascii(b, 0, 2) === 'BM' && b.length >= 26) return 'bmp';
  if (startsWith(b, [0x00, 0x00, 0x01, 0x00])) return 'ico';
  if (ascii(b, 0, 4) === '%PDF') return 'pdf';
  if (startsWith(b, [0x50, 0x4b, 0x03, 0x04])) return 'zip';
  if (startsWith(b, [0x1f, 0x8b])) return 'gzip';
  const text = new TextDecoder().decode(b.subarray(0, 512)).replace(/^﻿/, '').trimStart().toLowerCase();
  if (text.startsWith('<svg') || (text.startsWith('<?xml') && text.includes('<svg'))) return 'svg';
  if (text.startsWith('<!doctype html') || text.startsWith('<html')) return 'html';
  return null;
}

/** Reads pixel dimensions from the header, where the format allows it cheaply. */
export function imageDimensions(b: Uint8Array, format: SniffedFormat): { width: number; height: number } | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  try {
    switch (format) {
      case 'png':
        return ascii(b, 12, 4) === 'IHDR' ? { width: v.getUint32(16), height: v.getUint32(20) } : null;
      case 'gif':
        return { width: v.getUint16(6, true), height: v.getUint16(8, true) };
      case 'bmp':
        return { width: Math.abs(v.getInt32(18, true)), height: Math.abs(v.getInt32(22, true)) };
      case 'webp': {
        const chunk = ascii(b, 12, 4);
        const u24 = (o: number) => b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16);
        if (chunk === 'VP8X') return { width: 1 + u24(24), height: 1 + u24(27) };
        if (chunk === 'VP8 ') return { width: v.getUint16(26, true) & 0x3fff, height: v.getUint16(28, true) & 0x3fff };
        if (chunk === 'VP8L') {
          const [b0, b1, b2, b3] = [b[21]!, b[22]!, b[23]!, b[24]!];
          return { width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0xf) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
        }
        return null;
      }
      case 'jpeg': {
        // Walk marker segments until a start-of-frame (SOFn) marker.
        let i = 2;
        while (i + 9 < b.length) {
          if (b[i] !== 0xff) return null;
          const marker = b[i + 1]!;
          const len = v.getUint16(i + 2);
          if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            return { height: v.getUint16(i + 5), width: v.getUint16(i + 7) };
          }
          i += 2 + len;
        }
        return null;
      }
      default:
        return null;
    }
  } catch {
    return null; // header shorter than expected
  }
}

/** Classifies the first bytes of an image that the browser failed to display. */
export function classifyImageHead(bytes: Uint8Array): ImageProblem {
  const format = sniffFormat(bytes);
  if (!format || !BROWSER_IMAGE_FORMATS.has(format)) return { kind: 'wrong-content', actual: format };
  const dims = imageDimensions(bytes, format);
  if (dims && dims.width * dims.height > MAX_DISPLAY_PIXELS) return { kind: 'too-large', format, ...dims };
  return { kind: 'undecodable', format, ...(dims ?? {}) };
}

export async function diagnoseImage(api: ContentSource, node: ViewerFile, signal?: AbortSignal): Promise<ImageProblem> {
  try {
    const { bytes } = await api.readHead(node.id, node.size, DIAGNOSE_BYTES, signal);
    return classifyImageHead(bytes);
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') throw err;
    if (err instanceof ApiError) {
      if (err.status === 401) return { kind: 'unauthorized' }; // readHead has already signalled the app
      if (err.status === 404) return { kind: 'missing' };
      return { kind: 'server', status: err.status, requestId: err.requestId };
    }
    if (err instanceof NetworkError) return { kind: 'network' };
    return { kind: 'network' };
  }
}

/** Problems worth one automatic retry with a fresh request (bypassing any bad cache entry). */
export const isTransient = (p: ImageProblem) => p.kind === 'network' || p.kind === 'undecodable' || p.kind === 'server';
