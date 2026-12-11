/**
 * Owns recording state in the main process: one recording per pane identity,
 * cookie injection for anti-leech CDNs, and file naming on disk.
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { app, session } from 'electron';
import { LIVEHUB_PARTITION } from './constants';
import { getNativeCore } from './native-core';
import {
  buildRecordingFileName,
  resolveRecordDir,
  toPartFileName,
} from '../shared/recorder';
import { RECORD_SETTING_DEFAULTS } from '../shared/recorder-settings';
import type {
  PlatformId,
  PendingRecording,
  RecordingInfo,
  RecordingStopResult,
  StartRecordingInput,
  StartRecordingResult,
} from '../shared/types';

interface PaneRecording {
  recordingId: string;
  startedAt: number;
  platform: PlatformId;
  title: string;
  filePath: string;
  state: 'recording' | 'stopping' | 'stopped' | 'failed';
  lastError?: string;
}

/** Desktop UA for CDN requests; matches the platform the app impersonates. */
const RECORDING_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

const recordings = new Map<string /* paneUid */, PaneRecording>();

let configuredRecordDir: string | undefined;

/** Called when settings load or change so new recordings land in the right place. */
export function setRecordDir(dir: string | undefined): void {
  configuredRecordDir = dir;
}

export function getRecordDir(): string {
  return resolveRecordDir(configuredRecordDir, app.getPath('videos'));
}

/**
 * Cookies are required because the Rust HTTP stack never passes through
 * Electron's `webRequest.onBeforeSendHeaders` hook, so anti-leech headers and
 * login state must be carried explicitly.
 */
/** The subset of an Electron cookie this module needs to make a decision. */
export interface ScopableCookie {
  name: string;
  value: string;
  /** Leading dot marks a domain cookie; absent means host-only. */
  domain?: string;
}

/**
 * Formats the cookies that may legitimately be sent to `host`.
 *
 * Kept pure so the security rule is testable without a live session: a cookie
 * is only included when its domain covers the target host. Deriving the domain
 * by taking the last two labels instead (a.co.uk -> co.uk) would collect
 * unrelated sites' cookies and hand them to the stream server.
 */
export function scopeCookiesToHost(cookies: ReadonlyArray<ScopableCookie>, host: string): string {
  const hostLower = host.toLowerCase();
  const scoped = cookies.filter((c) => {
    const raw = (c.domain ?? '').replace(/^\./, '').toLowerCase();
    if (!raw) return true; // host-only cookie: the jar already scoped it
    return hostLower === raw || hostLower.endsWith(`.${raw}`);
  });
  return scoped.map((c) => `${c.name}=${c.value}`).join('; ');
}

/**
 * Minimal view of a cookie jar, so the collection path can be tested without
 * Electron. Mirrors what `session.cookies.get` accepts and returns.
 */
export interface CookieJar {
  get(filter: { url?: string; domain?: string }): Promise<ScopableCookie[]>;
}

/**
 * Collects the cookies safe to send to the stream behind `url`.
 *
 * The jar is queried by url, never by a domain derived from the host: taking
 * the last two labels (a.co.uk -> co.uk) asks for a public suffix and returns
 * unrelated sites' cookies before any filtering could help. The per-cookie
 * domain check is a second line of defence, not the primary one.
 */
export async function collectCookiesForUrl(
  url: string,
  jar?: CookieJar | null
): Promise<string> {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return '';
  }

  try {
    const target = jar ?? session.fromPartition(LIVEHUB_PARTITION).cookies;
    const cookies = await target.get({ url });
    return scopeCookiesToHost(cookies, host);
  } catch {
    return '';
  }
}

function uniqueTarget(dir: string, fileName: string): { fileName: string; filePath: string } {
  const stem = fileName.endsWith('.mp4') ? fileName.slice(0, -4) : fileName;
  for (let n = 1; n < 1000; n += 1) {
    const candidate = n === 1 ? `${stem}.mp4` : `${stem}_${n}.mp4`;
    const full = path.join(dir, candidate);
    const partFull = path.join(dir, toPartFileName(candidate));
    if (!existsSync(full) && !existsSync(partFull)) {
      return { fileName: candidate, filePath: full };
    }
  }
  const fallback = `${stem}_${Date.now()}.mp4`;
  return { fileName: fallback, filePath: path.join(dir, fallback) };
}

/** True when this pane is currently recording (or finishing up). */
export function isPaneRecording(paneUid: string): boolean {
  const rec = recordings.get(paneUid);
  return Boolean(rec && rec.state !== 'stopped' && rec.state !== 'failed');
}

export async function startPaneRecording(input: StartRecordingInput): Promise<StartRecordingResult> {
  const native = getNativeCore();
  if (!native || typeof native.startRecording !== 'function') {
    return { ok: false, error: '未检测到支持录制的 Rust 原生核心' };
  }

  if (isPaneRecording(input.paneUid)) {
    return { ok: false, error: '该分屏正在录制中' };
  }

  const dir = getRecordDir();
  // Refuse to start a take that cannot finish: an hour of capture is several
  // gigabytes, and a full disk mid-recording leaves a broken file.
  const disk = assessDiskSpace({
    freeBytes: await getFreeDiskBytes(dir),
    warnGb: input.diskWarnGb ?? RECORD_SETTING_DEFAULTS.recordDiskWarnGb,
  });
  if (!disk.ok) {
    return { ok: false, error: disk.message ?? '磁盘空间不足' };
  }

  const baseName = buildRecordingFileName(input.platform, input.title, new Date());
  const { fileName, filePath } = uniqueTarget(dir, baseName);
  const recordingId = `${input.paneUid}:${Date.now()}`;
  const cookie = await collectCookiesForUrl(input.url);

  try {
    // napi-rs maps `Option<String>` from `undefined`, NOT `null`; passing null
    // throws "Failed to convert JavaScript value Null into rust type String".
    await native.startRecording({
      id: recordingId,
      url: input.url,
      fallbackUrl: input.fallbackUrl || undefined,
      referer: input.referer ?? '',
      // The CDN sees this request, not the browser: carry a real desktop UA so
      // the stream is not treated as a bot client.
      userAgent: RECORDING_USER_AGENT,
      cookie: cookie || undefined,
      outputDir: dir,
      fileName,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message };
  }

  recordings.set(input.paneUid, {
    recordingId,
    startedAt: Date.now(),
    platform: input.platform,
    title: input.title,
    filePath,
    state: 'recording',
  });

  return { ok: true, recordingId, filePath };
}

/** Signals a stop; returns immediately so the UI never blocks. */
export function stopPaneRecording(paneUid: string): boolean {
  const rec = recordings.get(paneUid);
  if (!rec || rec.state !== 'recording') {
    return false;
  }
  const native = getNativeCore();
  if (!native) {
    rec.state = 'failed';
    rec.lastError = 'Rust 原生核心不可用';
    return false;
  }
  try {
    native.stopRecording(rec.recordingId);
    rec.state = 'stopping';
    return true;
  } catch (error) {
    rec.state = 'failed';
    rec.lastError = error instanceof Error ? error.message : String(error);
    return false;
  }
}

/** Waits for the finalize step and reports the finished file. */
export async function awaitPaneRecording(
  paneUid: string,
  timeoutMs = 10_000
): Promise<RecordingStopResult | null> {
  const rec = recordings.get(paneUid);
  if (!rec) {
    return null;
  }
  const native = getNativeCore();
  if (!native) {
    return null;
  }

  try {
    const result = await native.awaitRecordingFinalized(rec.recordingId, timeoutMs);
    if (!result) {
      return null;
    }
    rec.state = 'stopped';
    return {
      filePath: result.filePath,
      durationMs: result.durationMs,
      bytes: result.bytes,
      interrupted: result.interrupted,
      codec: result.codec,
    };
  } catch (error) {
    rec.state = 'failed';
    rec.lastError = error instanceof Error ? error.message : String(error);
    return null;
  }
}

export function getPaneRecordingInfo(paneUid: string): RecordingInfo | null {
  const rec = recordings.get(paneUid);
  if (!rec) {
    return null;
  }
  const native = getNativeCore();
  const status = native?.getRecordingStatus?.(rec.recordingId) ?? null;
  return {
    paneUid,
    recordingId: rec.recordingId,
    startedAt: rec.startedAt,
    state: rec.state,
    durationMs: status?.durationMs ?? (rec.state === 'recording' ? Date.now() - rec.startedAt : 0),
    bytes: status?.bytes ?? 0,
    lastError: status?.lastError ?? rec.lastError,
  };
}

/** Clears the pane entry after the UI has consumed the result. */
export function forgetPaneRecording(paneUid: string): void {
  const rec = recordings.get(paneUid);
  if (rec && rec.state !== 'recording' && rec.state !== 'stopping') {
    recordings.delete(paneUid);
  }
}

/** Stops every active recording and waits briefly, used on app quit. */
export async function stopAllRecordings(timeoutMs = 5000): Promise<{ stopped: number; timedOut: boolean }> {
  const active = [...recordings.entries()].filter(([, r]) => r.state === 'recording');
  if (active.length === 0) {
    return { stopped: 0, timedOut: false };
  }
  for (const [paneUid] of active) {
    stopPaneRecording(paneUid);
  }
  const results = await Promise.all(
    active.map(([paneUid]) => awaitPaneRecording(paneUid, timeoutMs))
  );
  return { stopped: results.filter(Boolean).length, timedOut: results.some((r) => r === null) };
}

const GB_BYTES = 1024 ** 3;

/**
 * Decides whether there is room to start a recording.
 *
 * Kept pure so the rule is testable: `freeBytes` is null when the platform
 * cannot report it, and a threshold of 0 means the user disabled the check.
 */
export function assessDiskSpace(input: {
  freeBytes: number | null;
  warnGb: number;
}): { ok: boolean; message?: string } {
  const { freeBytes, warnGb } = input;
  if (!Number.isFinite(warnGb) || warnGb <= 0) return { ok: true };
  if (freeBytes === null || !Number.isFinite(freeBytes)) return { ok: true };
  if (freeBytes >= warnGb * GB_BYTES) return { ok: true };
  const freeGb = freeBytes / GB_BYTES;
  return {
    ok: false,
    message:
      `磁盘剩余空间不足：${freeGb.toFixed(1)} GB，低于设定的 ${warnGb} GB。` +
      '清理空间或在设置中调低阈值后再录制。',
  };
}

/** Free bytes on the volume holding `dir`, or null when it cannot be read. */
export async function getFreeDiskBytes(dir: string): Promise<number | null> {
  try {
    const { statfs } = await import('node:fs/promises');
    const stats = await statfs(dir);
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
}

/**
 * Total bytes of `*.mp4` files in the recordings folder. Counting only our own
 * outputs keeps the number meaningful if the user points us at a shared folder.
 */
export async function getRecordDirUsage(): Promise<{ dir: string; totalBytes: number; fileCount: number }> {
  const dir = getRecordDir();
  let totalBytes = 0;
  let fileCount = 0;
  try {
    const { readdir, stat } = await import('node:fs/promises');
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.mp4')) continue;
      try {
        const info = await stat(path.join(dir, entry.name));
        totalBytes += info.size;
        fileCount += 1;
      } catch {
        // skip unreadable entries
      }
    }
  } catch {
    // missing/unreadable directory: report zero rather than failing
  }
  return { dir, totalBytes, fileCount };
}

/**
 * Cache directories Electron maintains under userData. Their names are part of
 * Chromium's on-disk layout, not this app's choice.
 */
const CACHE_DIR_NAMES = [
  'Cache',
  'Code Cache',
  'GPUCache',
  'GraphiteDawnCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GPUPersistentCache',
] as const;

/** Recursively totals the bytes under `dir`; unreadable entries count as 0. */
async function directorySize(dir: string): Promise<number> {
  const { readdir, stat } = await import('node:fs/promises');
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const child = path.join(dir, entry.name);
    try {
      total += entry.isDirectory() ? await directorySize(child) : (await stat(child)).size;
    } catch {
      // Skip what we cannot read; the total is a lower bound.
    }
  }
  return total;
}

/**
 * Size of the app's own caches plus the directory holding them.
 *
 * Only Electron's cache folders are counted: settings, login state and the
 * recordings themselves live elsewhere and must not be reported as "cache".
 */
export async function getCacheUsage(): Promise<{ dir: string; totalBytes: number }> {
  const dir = app.getPath('userData');
  let totalBytes = 0;
  for (const name of CACHE_DIR_NAMES) {
    totalBytes += await directorySize(path.join(dir, name));
  }
  return { dir, totalBytes };
}

/** Promotes leftover part files left by a crash. */
export function recoverPendingRecordings(): PendingRecording[] {
  const native = getNativeCore();
  if (!native?.recoverPendingRecordings) {
    return [];
  }
  try {
    return native.recoverPendingRecordings(getRecordDir());
  } catch {
    return [];
  }
}

/** Test hook: clears in-memory pane state. */
export function __resetRecordingsForTests(): void {
  recordings.clear();
}
