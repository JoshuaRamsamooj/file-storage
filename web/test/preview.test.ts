import { describe, expect, it } from 'vitest';
import { decodeTextPreview, formatJson, looksBinary, parseDelimited, previewKind } from '../src/viewer/preview';

const file = (name: string, mimeType: string | null = null) => ({ type: 'file' as const, name, mimeType });

describe('previewKind', () => {
  it.each([
    [file('a.png', 'image/png'), 'image'],
    [file('a.svg', 'image/svg+xml'), 'image'],
    [file('a.heic', 'image/heic'), 'none'],
    [file('a.mp4', 'video/mp4'), 'video'],
    [file('a.mp3', 'audio/mpeg'), 'audio'],
    [file('a.pdf', 'application/pdf'), 'pdf'],
    [file('a.csv', 'text/csv'), 'csv'],
    [file('a.tsv', 'application/octet-stream'), 'csv'],
    [file('a.json', 'application/json'), 'json'],
    [file('notes.md', 'text/markdown'), 'text'],
    [file('main.ts', 'application/octet-stream'), 'text'],
    [file('Dockerfile', 'application/octet-stream'), 'text'],
    [file('a.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), 'none'],
    [file('a.zip', 'application/zip'), 'none'],
    [file('blob', null), 'none'],
  ])('%o → %s', (node, kind) => expect(previewKind(node)).toBe(kind));

  it('never previews folders', () => {
    expect(previewKind({ type: 'folder', name: 'x.png', mimeType: null })).toBe('none');
  });
});

describe('text decoding', () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  it('detects binary content', () => {
    expect(looksBinary(enc('hello\nworld\t!'))).toBe(false);
    expect(looksBinary(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]))).toBe(true);
    expect(looksBinary(new Uint8Array(0))).toBe(false);
  });
  it('strips the BOM and cuts truncated text at the last full line', () => {
    expect(decodeTextPreview(enc('﻿line1\nline2\npart'), true)).toBe('line1\nline2');
    expect(decodeTextPreview(enc('line1\nline2'), false)).toBe('line1\nline2');
    // A multi-byte character split by the byte limit is dropped with its line.
    const bytes = enc('ok\nnaïve');
    expect(decodeTextPreview(bytes.subarray(0, bytes.length - 3), true)).toBe('ok');
  });
});

describe('parseDelimited', () => {
  it('handles quotes, escaped quotes, embedded newlines and CRLF', () => {
    const csv = 'name,note\r\n"Smith, J","said ""hi"""\r\nDoe,"two\nlines"\r\n\r\n';
    expect(parseDelimited(csv, ',').rows).toEqual([
      ['name', 'note'],
      ['Smith, J', 'said "hi"'],
      ['Doe', 'two\nlines'],
    ]);
  });
  it('supports tabs and stops at the row limit', () => {
    const { rows, complete } = parseDelimited('a\tb\n1\t2\n3\t4\n5\t6\n', '\t', 2);
    expect(rows).toEqual([['a', 'b'], ['1', '2']]);
    expect(complete).toBe(false);
  });
});

describe('formatJson', () => {
  it('pretty-prints valid JSON and leaves invalid JSON alone', () => {
    expect(formatJson('{"a":[1,2]}')).toEqual({ text: '{\n  "a": [\n    1,\n    2\n  ]\n}', formatted: true });
    expect(formatJson('{"a":')).toEqual({ text: '{"a":', formatted: false });
  });
});
