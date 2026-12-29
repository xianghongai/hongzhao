import { describe, expect, it } from 'vitest';

import {
  MAX_FILE_SIZE,
  formatBytes,
  formatSpeed,
  generateTransferId,
  isPreviewableImage,
  parseControlMessage,
  sanitizeFileName,
  serializeControlMessage,
} from '@/lib/transfer/protocol';

describe('control messages', () => {
  it('round-trips valid text, file-start, file-end, file-cancel and bye frames', () => {
    const samples = [
      { t: 'text', id: 'm1', text: 'hello world' },
      { t: 'file-start', id: 'f1', name: 'photo.png', size: 1024, mime: 'image/png' },
      { t: 'file-end', id: 'f1' },
      { t: 'file-cancel', id: 'f1' },
      { t: 'bye' },
    ] as const;

    for (const msg of samples) {
      expect(parseControlMessage(serializeControlMessage(msg))).toEqual(msg);
    }
  });

  it('sanitizes incoming filenames on file-start', () => {
    const raw = serializeControlMessage({
      t: 'file-start',
      id: 'f1',
      name: '../../etc/passwd\0.txt',
      size: 10,
      mime: 'text/plain',
    });
    const parsed = parseControlMessage(raw);
    expect(parsed).toEqual({
      t: 'file-start',
      id: 'f1',
      name: '_.._etc_passwd_.txt',
      size: 10,
      mime: 'text/plain',
    });
  });

  it('rejects invalid JSON, unknown types and out-of-range file sizes', () => {
    expect(parseControlMessage('not-json')).toBeNull();
    expect(parseControlMessage('{}')).toBeNull();
    expect(parseControlMessage(JSON.stringify({ t: 'unknown' }))).toBeNull();
    expect(parseControlMessage(JSON.stringify({ t: 'text', id: '', text: 'hi' }))).toBeNull();
    expect(
      parseControlMessage(JSON.stringify({ t: 'file-start', id: 'f1', name: 'a.bin', size: -1, mime: '' }))
    ).toBeNull();
    expect(
      parseControlMessage(
        JSON.stringify({ t: 'file-start', id: 'f1', name: 'huge.bin', size: MAX_FILE_SIZE + 1, mime: '' })
      )
    ).toBeNull();
  });
});

describe('sanitizeFileName', () => {
  it('removes path separators and falls back when empty', () => {
    expect(sanitizeFileName('report/2026:final?.pdf')).toBe('report_2026_final_.pdf');
    expect(sanitizeFileName('...')).toBe('file');
    expect(sanitizeFileName('   ')).toBe('file');
  });
});

describe('formatBytes and formatSpeed', () => {
  it('formats sizes across units cleanly', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.50 KB');
    expect(formatBytes(15 * 1024 * 1024)).toBe('15.0 MB');
    expect(formatBytes(150 * 1024 * 1024)).toBe('150 MB');
    expect(formatSpeed(2 * 1024 * 1024)).toBe('2.00 MB/s');
  });
});

describe('generateTransferId and isPreviewableImage', () => {
  it('generates distinct base64url IDs', () => {
    const a = generateTransferId();
    const b = generateTransferId();
    expect(a).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(a).not.toBe(b);
  });

  it('recognizes safe raster image MIME types only', () => {
    expect(isPreviewableImage('image/png')).toBe(true);
    expect(isPreviewableImage('IMAGE/JPEG')).toBe(true);
    expect(isPreviewableImage('image/svg+xml')).toBe(false);
    expect(isPreviewableImage('application/pdf')).toBe(false);
  });
});
