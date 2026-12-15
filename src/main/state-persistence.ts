import fs from 'node:fs/promises';
import path from 'node:path';
import type { MiniWindowBounds, PersistedState, WindowBounds } from '../shared/types';

interface StatePersistenceOptions {
  getFilePath: () => string;
  getLatestState: () => PersistedState | null;
  getWindowBounds: () => WindowBounds | undefined;
  getMiniWindowBounds?: () => MiniWindowBounds | undefined;
  onStatusChanged?: (failed: boolean, error?: unknown) => void;
  onReadOnlyRecoveryChanged?: (readOnly: boolean, error?: unknown) => void;
  readFile?: (filePath: string) => Promise<string>;
  retryDelayMs?: number;
  files?: Pick<typeof fs, 'mkdir' | 'writeFile' | 'rename'>;
}

export class StatePersistence {
  private queue: Promise<boolean> = Promise.resolve(true);
  private failed = false;
  private readOnlyRecovery = false;
  private retriesPaused = false;
  private retryTimer: NodeJS.Timeout | undefined;
  private flushedState: PersistedState | null = null;
  private flushedBounds: WindowBounds | undefined;
  private flushedMiniBounds: MiniWindowBounds | undefined;

  constructor(private readonly options: StatePersistenceOptions) {}

  get hasFailed(): boolean {
    return this.failed;
  }

  get isReadOnlyRecovery(): boolean {
    return this.readOnlyRecovery;
  }

  async readInitialState<T>(decode: (raw: string) => T, createDefault: () => T): Promise<T | null> {
    let decoded: T;
    try {
      const filePath = this.options.getFilePath();
      let raw: string;
      try {
        raw = await (this.options.readFile?.(filePath) ?? fs.readFile(filePath, 'utf-8'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT' && !this.readOnlyRecovery) {
          return createDefault();
        }
        throw error;
      }
      decoded = decode(raw);
    } catch (error) {
      this.setReadOnlyRecovery(true, error);
      return null;
    }
    this.setReadOnlyRecovery(false);
    return decoded;
  }

  waitForIdle(): Promise<boolean> {
    return this.readOnlyRecovery ? Promise.resolve(false) : this.queue;
  }

  pauseRetries(): void {
    this.retriesPaused = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  saveLatest(): Promise<boolean> {
    if (this.readOnlyRecovery) return Promise.resolve(false);
    this.queue = this.queue.then(() => this.writeLatest());
    return this.queue;
  }

  async flushForQuit(timeoutMs: number): Promise<'saved' | 'failed' | 'timeout' | 'read-only'> {
    if (this.readOnlyRecovery) return 'read-only';
    let timer: NodeJS.Timeout | undefined;
    let expired = false;
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve('timeout');
      }, timeoutMs);
    });
    try {
      while (!expired) {
        const result = await Promise.race([this.saveLatest(), deadline]);
        if (this.readOnlyRecovery) return 'read-only';
        if (result === 'timeout') return result;
        if (!result || this.failed) return 'failed';
        if (this.flushedState === this.options.getLatestState() &&
            this.flushedBounds === this.options.getWindowBounds() &&
            this.flushedMiniBounds === this.options.getMiniWindowBounds?.()) return 'saved';
      }
      return 'timeout';
    } finally {
      clearTimeout(timer);
    }
  }

  private async writeLatest(): Promise<boolean> {
    if (this.readOnlyRecovery) return false;
    try {
      const state = this.options.getLatestState();
      const bounds = this.options.getWindowBounds();
      const miniBounds = this.options.getMiniWindowBounds?.();
      if (
        !state ||
        (state === this.flushedState &&
          bounds === this.flushedBounds &&
          miniBounds === this.flushedMiniBounds)
      ) {
        return !this.failed;
      }

      const files = this.options.files ?? fs;
      const filePath = this.options.getFilePath();
      const tmpPath = `${filePath}.tmp`;
      const snapshot = {
        ...state,
        settings: {
          ...state.settings,
          ...(bounds ? { windowBounds: bounds } : {}),
          ...(miniBounds ? { miniWindowBounds: miniBounds } : {}),
        },
      };
      await files.mkdir(path.dirname(filePath), { recursive: true });
      await files.writeFile(tmpPath, JSON.stringify(snapshot, null, 2), 'utf-8');
      if (this.readOnlyRecovery) return false;
      await files.rename(tmpPath, filePath);
      this.flushedState = state;
      this.flushedBounds = bounds;
      this.flushedMiniBounds = miniBounds;
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.updateFailure(false);
      return true;
    } catch (error) {
      this.updateFailure(true, error);
      if (!this.readOnlyRecovery && !this.retriesPaused && !this.retryTimer) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined;
          void this.saveLatest();
        }, this.options.retryDelayMs ?? 1000);
      }
      return false;
    }
  }

  private setReadOnlyRecovery(readOnly: boolean, error?: unknown): void {
    if (readOnly === this.readOnlyRecovery) return;
    this.readOnlyRecovery = readOnly;
    if (readOnly) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    try {
      this.options.onReadOnlyRecoveryChanged?.(readOnly, error);
    } catch {
      // 读取保护独立于界面通知。
    }
  }

  private updateFailure(failed: boolean, error?: unknown): void {
    if (failed === this.failed) return;
    this.failed = failed;
    try {
      this.options.onStatusChanged?.(failed, error);
    } catch {
      // 状态通知失败不影响后续写盘和重试。
    }
  }
}

export async function finishStateSaveForQuit<Window>(
  persistence: Pick<StatePersistence, 'flushForQuit'>,
  getParent: () => Window | undefined,
  retry: (reason: 'timeout' | 'failed', parent: Window | undefined) => Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  for (;;) {
    const result = await persistence.flushForQuit(timeoutMs);
    if ((result === 'saved' || result === 'read-only') || !await retry(result, getParent())) return;
  }
}
