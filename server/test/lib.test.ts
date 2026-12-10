import { describe, expect, it } from 'vitest';
import { normalizeName, numberedName } from '../src/lib/names.js';
import { parseRange } from '../src/lib/range.js';
import { categoryOf, resolveMimeType } from '../src/lib/mime.js';

describe('parseRange', () => {
  it.each([
    ['bytes=0-99', { start: 0, end: 99 }],
    ['bytes=990-', { start: 990, end: 999 }],
    ['bytes=-5', { start: 995, end: 999 }],
    ['bytes=-5000', { start: 0, end: 999 }],
    ['bytes=500-5000', { start: 500, end: 999 }],
  ])('%s', (header, expected) => expect(parseRange(header, 1000)).toEqual(expected));

  it('handles unsatisfiable and ignorable ranges', () => {
    expect(parseRange('bytes=1000-', 1000)).toBe('unsatisfiable');
    expect(parseRange('bytes=-0', 1000)).toBe('unsatisfiable');
    expect(parseRange(undefined, 1000)).toBeNull();
    expect(parseRange('bytes=5-1', 1000)).toBeNull();
    expect(parseRange('bytes=0-1,5-6', 1000)).toBeNull();
    expect(parseRange('items=0-1', 1000)).toBeNull();
  });
});

describe('names', () => {
  it('numbers duplicates before the extension', () => {
    expect(numberedName('a.txt', 1)).toBe('a (1).txt');
    expect(numberedName('archive.tar.gz', 2)).toBe('archive.tar (2).gz');
    expect(numberedName('.env', 1)).toBe('.env (1)');
    expect(numberedName('README', 3)).toBe('README (3)');
  });
  it('normalizes unicode and whitespace', () => {
    expect(normalizeName('  café  ')).toBe('café');
  });
});

describe('mime', () => {
  it('prefers a specific declared type and falls back to the extension', () => {
    expect(resolveMimeType('a.png', 'image/png')).toBe('image/png');
    expect(resolveMimeType('a.png', 'application/octet-stream')).toBe('image/png');
    expect(resolveMimeType('a.png', '')).toBe('image/png');
    expect(resolveMimeType('a.unknown', undefined)).toBe('application/octet-stream');
    expect(resolveMimeType('a', 'not a mime')).toBe('application/octet-stream');
  });
  it('categorizes', () => {
    expect(categoryOf('video/mp4')).toBe('video');
    expect(categoryOf('application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe('document');
    expect(categoryOf('application/zip')).toBe('archive');
    expect(categoryOf('application/octet-stream')).toBe('other');
  });
});
