/**
 * Recording helpers shared by the main process and the renderer.
 *
 * This module must stay free of Node builtins (no `node:path`, no `fs`) because
 * the renderer imports it under `nodeIntegration: false`.
 */

/**
 * Formats a byte count for display, e.g. "12.3 GB".
 *
 * Non-finite or negative input reads as "0 B" so a failed measurement never
 * shows up as "NaN GB".
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'] as const;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/** Extension for finished recordings; the in-progress marker is `__rec.part`. */
export const RECORD_FILE_SUFFIX = '.mp4';

/**
 * Suffix of an in-progress recording. Must stay identical to
 * `PART_MARKER` in crates/livehub-core/src/recorder/session.rs — the Rust side
 * writes these names and the recovery scan matches on them.
 */
export const RECORD_PART_MARKER = '__rec.part';

/** Builds the in-progress file name for a final file name. */
export function toPartFileName(finalName: string): string {
  const stem = finalName.endsWith(RECORD_FILE_SUFFIX)
    ? finalName.slice(0, -RECORD_FILE_SUFFIX.length)
    : finalName;
  return `${stem}${RECORD_PART_MARKER}`;
}

/** Fallback title when a stream has no usable name. */
export const UNNAMED_FALLBACK = '未命名';

/** Default subdirectory under the user's Videos folder. */
export const DEFAULT_RECORD_SUBDIR = 'Your Own Live Recordings';

const RESERVED_CHARS = /[/\\:*?"<>|]/g;

/**
 * Makes a string safe to embed in a file name on Windows, macOS and Linux.
 * Reserved characters collapse into a single underscore; leading/trailing
 * whitespace and trailing dots are removed (Windows rejects those).
 */
export function sanitizeFileNamePart(raw: string): string {
  const collapsed = String(raw ?? '')
    .replace(RESERVED_CHARS, '_')
    .replace(/_+/g, '_')
    .trim()
    .replace(/[.\s]+$/, '')
    .replace(/^[.\s]+/, '');
  return collapsed || UNNAMED_FALLBACK;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * Builds `{platform}_{title}_{yyyyMMdd_HHmmss}.mp4` using local time, which is
 * what a person browsing their recordings folder expects.
 */
export function buildRecordingFileName(platform: string, title: string, at: Date): string {
  const yyyy = at.getFullYear();
  const stamp =
    `${yyyy}${pad2(at.getMonth() + 1)}${pad2(at.getDate())}_` +
    `${pad2(at.getHours())}${pad2(at.getMinutes())}${pad2(at.getSeconds())}`;
  return `${sanitizeFileNamePart(platform)}_${sanitizeFileNamePart(title)}_${stamp}${RECORD_FILE_SUFFIX}`;
}

/**
 * Picks the recording directory. Paths are joined with `/` and Windows
 * separators are normalized, so this works identically in both processes.
 */
export function resolveRecordDir(configured: string | undefined, videosDir: string): string {
  const trimmed = (configured ?? '').trim().replace(/\\/g, '/');
  if (trimmed) {
    return trimmed.replace(/\/+$/, '');
  }
  const base = String(videosDir ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  // A missing videos directory must never degrade into a drive-root path like
  // "/Your Own Live Recordings": on Windows that resolves to C:\ and the
  // directory cannot be created without elevation.
  if (!base) {
    return DEFAULT_RECORD_SUBDIR;
  }
  return `${base}/${DEFAULT_RECORD_SUBDIR}`;
}
