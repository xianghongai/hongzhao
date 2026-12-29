import { base64urlnopad } from '@scure/base';

/**
 * Framing and formatting helpers for the ordered, reliable WebRTC DataChannel.
 *
 * Text messages and file metadata travel as JSON strings; raw file chunks travel as
 * ArrayBuffer/Uint8Array binary messages. Because the channel is ordered and files send
 * sequentially, every binary frame between `file-start` and `file-end` belongs to the
 * active file, while text frames can still arrive mid-transfer.
 */

export const DATA_CHANNEL_LABEL = 'hongzhao-transfer';

/** 16 KiB stays within every browser's safe SCTP message size without fragmentation. */
export const CHUNK_SIZE = 16 * 1024;
export const HIGH_WATER_MARK = 256 * 1024;
export const LOW_WATER_MARK = 64 * 1024;

/** Received files live in memory only (no storage); cap per-file size to protect mobile RAM. */
export const MAX_FILE_SIZE = 200 * 1024 * 1024;
export const MAX_TEXT_LENGTH = 500_000;

export type ControlMessage =
  | { t: 'text'; id: string; text: string }
  | { t: 'file-start'; id: string; name: string; size: number; mime: string }
  | { t: 'file-end'; id: string }
  | { t: 'file-cancel'; id: string }
  | { t: 'bye' };

export function serializeControlMessage(message: ControlMessage): string {
  return JSON.stringify(message);
}

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

/** Validates an incoming JSON control frame; returns null on malformed payloads. */
export function parseControlMessage(raw: string): ControlMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || !('t' in parsed)) {
    return null;
  }
  const msg = parsed as Record<string, unknown>;
  switch (msg.t) {
    case 'text':
      if (isNonEmptyString(msg.id, 64) && typeof msg.text === 'string' && msg.text.length <= MAX_TEXT_LENGTH) {
        return { t: 'text', id: msg.id, text: msg.text };
      }
      return null;
    case 'file-start':
      if (
        isNonEmptyString(msg.id, 64) &&
        typeof msg.name === 'string' &&
        typeof msg.size === 'number' &&
        Number.isInteger(msg.size) &&
        msg.size >= 0 &&
        msg.size <= MAX_FILE_SIZE &&
        typeof msg.mime === 'string' &&
        msg.mime.length <= 200
      ) {
        return { t: 'file-start', id: msg.id, name: sanitizeFileName(msg.name), size: msg.size, mime: msg.mime };
      }
      return null;
    case 'file-end':
      return isNonEmptyString(msg.id, 64) ? { t: 'file-end', id: msg.id } : null;
    case 'file-cancel':
      return isNonEmptyString(msg.id, 64) ? { t: 'file-cancel', id: msg.id } : null;
    case 'bye':
      return { t: 'bye' };
    default:
      return null;
  }
}

/** Strips path separators and control characters so received filenames are safe for downloads. */
export function sanitizeFileName(name: string): string {
  // Replace path separators, control characters and leading dots.
  const cleaned = name
    .replace(/(?:\p{Cc}|[/\\:*?"<>|])+/gu, '_')
    .trim()
    .replace(/^\.+/, '');
  if (cleaned === '') {
    return 'file';
  }
  return cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned;
}

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB'] as const;

export function formatBytes(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (safe < 1024) {
    return `${Math.round(safe)} B`;
  }
  let value = safe;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < SIZE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${SIZE_UNITS[unitIndex]}`;
}

export function formatSpeed(bytesPerSecond: number): string {
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** Uses `crypto.getRandomValues` instead of `crypto.randomUUID` so non-secure contexts keep working. */
export function generateTransferId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return base64urlnopad.encode(bytes);
}

const PREVIEWABLE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);

export function isPreviewableImage(mime: string): boolean {
  return PREVIEWABLE_IMAGE_MIMES.has(mime.toLowerCase());
}
