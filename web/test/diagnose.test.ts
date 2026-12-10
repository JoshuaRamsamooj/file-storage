import { describe, expect, it } from 'vitest';
import { classifyImageHead, imageDimensions, sniffFormat } from '../src/viewer/diagnose';

const bytes = (...parts: (number[] | string)[]) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));
const u32be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16le = (n: number) => [n & 255, (n >>> 8) & 255];
const u32le = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const pngHead = (w: number, h: number) => bytes(PNG_SIG, u32be(13), 'IHDR', u32be(w), u32be(h), [8, 2, 0, 0, 0]);
const ftyp = (brand: string) => bytes(u32be(24), 'ftyp', brand, u32be(0), 'mif1heic');

describe('sniffFormat', () => {
  it.each([
    [pngHead(1, 1), 'png'],
    [bytes([0xff, 0xd8, 0xff, 0xe0]), 'jpeg'],
    [bytes('GIF89a', u16le(1), u16le(1)), 'gif'],
    [bytes('RIFF', u32le(0), 'WEBPVP8 '), 'webp'],
    [ftyp('heic'), 'heic'],
    [ftyp('avif'), 'avif'],
    [ftyp('isom'), 'mp4'],
    [bytes([0x49, 0x49, 0x2a, 0x00]), 'tiff'],
    [bytes('%PDF-1.7'), 'pdf'],
    [bytes([0x50, 0x4b, 0x03, 0x04]), 'zip'],
    [bytes('  <?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg">'), 'svg'],
    [bytes('<!DOCTYPE html><html>'), 'html'],
    [bytes('just some text'), null],
  ])('%#: %s', (b, expected) => expect(sniffFormat(b)).toBe(expected));
});

describe('imageDimensions', () => {
  it('reads PNG, GIF, BMP and WebP headers', () => {
    expect(imageDimensions(pngHead(30000, 20000), 'png')).toEqual({ width: 30000, height: 20000 });
    expect(imageDimensions(bytes('GIF89a', u16le(640), u16le(480)), 'gif')).toEqual({ width: 640, height: 480 });
    const bmp = bytes('BM', new Array(16).fill(0), u32le(800), u32le(-600 >>> 0), [0, 0]);
    expect(imageDimensions(bmp, 'bmp')).toEqual({ width: 800, height: 600 });
    const vp8x = bytes('RIFF', u32le(0), 'WEBPVP8X', u32le(10), [0, 0, 0, 0], [0x7f, 0x07, 0x00], [0x37, 0x04, 0x00]);
    expect(imageDimensions(vp8x, 'webp')).toEqual({ width: 1920, height: 1080 });
  });

  it('finds the JPEG frame header past other segments', () => {
    const app1 = [0xff, 0xe1, 0x00, 0x06, 1, 2, 3, 4];
    const sof0 = [0xff, 0xc0, 0x00, 0x11, 8, 0x04, 0x38, 0x07, 0x80, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    expect(imageDimensions(bytes([0xff, 0xd8], app1, sof0), 'jpeg')).toEqual({ width: 1920, height: 1080 });
  });

  it('returns null for truncated headers instead of throwing', () => {
    expect(imageDimensions(bytes(PNG_SIG), 'png')).toBeNull();
  });
});

describe('classifyImageHead', () => {
  it('spots files whose content is not a browser image format', () => {
    expect(classifyImageHead(ftyp('heic'))).toEqual({ kind: 'wrong-content', actual: 'heic' });
    expect(classifyImageHead(bytes('%PDF-1.4'))).toEqual({ kind: 'wrong-content', actual: 'pdf' });
    expect(classifyImageHead(bytes('hello'))).toEqual({ kind: 'wrong-content', actual: null });
  });
  it('flags images too large to decode', () => {
    expect(classifyImageHead(pngHead(30000, 30000))).toEqual({ kind: 'too-large', format: 'png', width: 30000, height: 30000 });
  });
  it('otherwise reports a valid-looking but undecodable image', () => {
    expect(classifyImageHead(pngHead(800, 600))).toEqual({ kind: 'undecodable', format: 'png', width: 800, height: 600 });
  });
});
