import {
  MINI_WINDOW_MIN_HEIGHT,
  MINI_WINDOW_MIN_WIDTH,
  NORMAL_WINDOW_MIN_HEIGHT,
  NORMAL_WINDOW_MIN_WIDTH,
  createInitialMiniWindowState,
  isValidMiniSlot,
  sanitizeMiniBounds,
  sanitizeNormalBounds,
  shouldCaptureMiniWindowBounds,
  shouldCaptureNormalWindowBounds,
  type DisplayWorkArea,
} from '../shared/mini-window';
import type { MiniWindowBounds, MiniWindowPhase, MiniWindowState, WindowBounds } from '../shared/types';

export interface MiniWindowNormalSnapshot {
  normalBounds: WindowBounds;
  wasMaximized: boolean;
  wasAlwaysOnTop: boolean;
  wasMaximizable: boolean;
  wasMinimizable: boolean;
  wasFullScreenable: boolean;
}

export interface MiniWindowAdapter {
  readonly isMac: boolean;
  isAvailable: () => boolean;
  isFullScreen: () => boolean;
  isPlayerFullScreen: () => boolean;
  exitPlayerFullScreen: () => void;
  waitForLeaveFullScreen: (timeoutMs: number) => Promise<boolean>;
  isFullScreenable?: () => boolean;
  setFullScreenable?: (flag: boolean) => void;
  isMaximized: () => boolean;
  isMinimized: () => boolean;
  isVisible: () => boolean;
  unmaximize: () => void;
  waitForUnmaximize: (timeoutMs: number) => Promise<boolean>;
  maximize: () => void;
  getBounds: () => { x: number; y: number; width: number; height: number };
  getNormalBounds: () => { x: number; y: number; width: number; height: number };
  setBounds: (bounds: { x: number; y: number; width: number; height: number }) => void;
  setMinimumSize: (width: number, height: number) => void;
  isAlwaysOnTop: () => boolean;
  setAlwaysOnTop: (flag: boolean, level?: 'floating' | 'screen-saver') => void;
  isMaximizable: () => boolean;
  setMaximizable: (flag: boolean) => void;
  isMinimizable: () => boolean;
  setMinimizable: (flag: boolean) => void;
  setWindowButtonVisibility?: (visible: boolean) => void;
  setAspectRatio?: (ratio: number) => void;
  applyWindowChrome: (mode: 'normal' | 'mini') => void;
  getCurrentDisplayWorkArea: () => DisplayWorkArea;
  getAllDisplayWorkAreas: () => DisplayWorkArea[];
  getSavedMiniBounds: () => MiniWindowBounds | undefined;
  saveMiniBounds: (bounds: MiniWindowBounds) => void;
  onStateChanged: (state: MiniWindowState) => void;
}

export interface MiniWindowControllerOptions {
  leaveFullScreenTimeoutMs?: number;
  unmaximizeTimeoutMs?: number;
  lateUnmaximizeGraceMs?: number;
  now?: () => number;
}

interface PendingIntent {
  seq: number;
  enabled: boolean;
  slotIndex?: number;
}

export class MiniWindowController {
  private state: MiniWindowState = createInitialMiniWindowState();
  private snapshot: MiniWindowNormalSnapshot | null = null;
  private pendingFullScreenRestoreSnapshot: MiniWindowNormalSnapshot | null = null;
  private pendingLateUnmaximizeRestore: {
    snapshot: MiniWindowNormalSnapshot;
    gen: number;
    expiresAt: number;
  } | null = null;
  private awaitingUnmaximize = false;
  private queue: Promise<void> = Promise.resolve();
  private intentSeq = 0;
  private windowGeneration = 0;
  private latestIntent: PendingIntent | null = null;

  constructor(
    private readonly adapter: MiniWindowAdapter,
    private readonly options: MiniWindowControllerOptions = {}
  ) {}

  getState(): MiniWindowState {
    return { ...this.state };
  }

  getPhase(): MiniWindowPhase {
    return this.state.phase;
  }

  isMiniChromeActive(): boolean {
    return this.state.phase === 'entering' || this.state.phase === 'mini';
  }

  canCaptureNormalBounds(): boolean {
    if (!this.adapter.isAvailable()) return false;
    return shouldCaptureNormalWindowBounds(this.state.phase, {
      isFullScreen: this.adapter.isFullScreen(),
      isMinimized: this.adapter.isMinimized(),
    });
  }

  canCaptureMiniBounds(): boolean {
    if (!this.adapter.isAvailable()) return false;
    return shouldCaptureMiniWindowBounds(this.state.phase, {
      isFullScreen: this.adapter.isFullScreen(),
      isMinimized: this.adapter.isMinimized(),
      isMaximized: this.adapter.isMaximized(),
    });
  }

  captureCurrentMiniBounds(): MiniWindowBounds | undefined {
    if (!this.canCaptureMiniBounds() || !this.adapter.isVisible()) return undefined;
    const b = this.adapter.getBounds();
    const next: MiniWindowBounds = {
      x: Math.round(b.x),
      y: Math.round(b.y),
      width: Math.max(MINI_WINDOW_MIN_WIDTH, Math.round(b.width)),
      height: Math.max(MINI_WINDOW_MIN_HEIGHT, Math.round(b.height)),
    };
    this.adapter.saveMiniBounds(next);
    return next;
  }

  /**
   * Keeps the snapshot's normal always-on-top preference aligned if updated while in mini mode.
   */
  updateNormalAlwaysOnTop(flag: boolean): void {
    if (this.snapshot) {
      this.snapshot = { ...this.snapshot, wasAlwaysOnTop: Boolean(flag) };
    }
  }

  setMiniAlwaysOnTop(flag: boolean): MiniWindowState {
    if (this.state.phase !== 'mini' || !this.adapter.isAvailable()) {
      return this.getState();
    }
    const nextFlag = Boolean(flag);
    this.adapter.setAlwaysOnTop(nextFlag, 'floating');
    this.commitState({
      ...this.state,
      alwaysOnTop: this.adapter.isAlwaysOnTop(),
      error: undefined,
    });
    return this.getState();
  }

  ensureMiniBoundsVisible(): void {
    if (!this.canCaptureMiniBounds() || !this.adapter.isVisible()) {
      return;
    }
    const current = this.adapter.getBounds();
    const displays = this.adapter.getAllDisplayWorkAreas();
    const fallback = this.adapter.getCurrentDisplayWorkArea();
    const sanitized = sanitizeMiniBounds(
      {
        x: current.x,
        y: current.y,
        width: current.width,
        height: current.height,
      },
      displays,
      fallback
    );
    if (
      sanitized.x !== current.x ||
      sanitized.y !== current.y ||
      sanitized.width !== current.width ||
      sanitized.height !== current.height
    ) {
      this.adapter.setBounds({
        x: sanitized.x ?? fallback.x,
        y: sanitized.y ?? fallback.y,
        width: sanitized.width,
        height: sanitized.height,
      });
      this.adapter.saveMiniBounds(sanitized);
    }
  }

  setMiniMode(enabled: boolean, slotIndex?: number): Promise<MiniWindowState> {
    this.pendingLateUnmaximizeRestore = null;
    const seq = ++this.intentSeq;
    const gen = this.windowGeneration;
    const intent: PendingIntent = { seq, enabled: Boolean(enabled), slotIndex };
    this.latestIntent = intent;

    const run = this.queue.then(async () => {
      // Skip superseded intermediate toggle intents or intents from a closed window instance
      if (gen !== this.windowGeneration) return;
      if (this.latestIntent && this.latestIntent.seq !== intent.seq) {
        return;
      }
      if (!this.adapter.isAvailable()) {
        this.resetInternalState();
        return;
      }
      if (intent.enabled) {
        await this.enterMiniMode(intent.slotIndex, gen, intent.seq);
      } else {
        await this.exitMiniMode();
      }
    });

    this.queue = run.catch(() => {});
    return run.then(() => this.getState());
  }

  /**
   * Restores normal window cleanly if the renderer reloads or crashes while in mini mode
   * or while an enter request is still queued.
   */
  handleRendererReset(): Promise<MiniWindowState> {
    if (this.state.phase === 'normal' && !this.snapshot && !this.latestIntent?.enabled) {
      return Promise.resolve(this.getState());
    }
    return this.setMiniMode(false);
  }

  /**
   * Reconciles mini state if OS/HTML5 fullscreen is unexpectedly entered while in mini mode
   * or entering mini mode, without calling setBounds during the fullscreen animation.
   * Preserves the normal snapshot so bounds and maximize state restore on leave-full-screen.
   */
  handleUnexpectedFullScreenEnter(): void {
    if (!this.isMiniChromeActive() && !this.snapshot) return;
    this.pendingLateUnmaximizeRestore = null;
    const snapshot = this.snapshot;
    this.intentSeq += 1;
    this.latestIntent = null;
    if (snapshot) {
      this.pendingFullScreenRestoreSnapshot = snapshot;
    }
    this.snapshot = null;
    if (this.adapter.isAvailable()) {
      this.restoreNonBoundsChrome(snapshot);
    }
    this.commitState({
      active: false,
      phase: 'normal',
      slotIndex: null,
      alwaysOnTop: false,
    });
  }

  /**
   * Restores preserved normal bounds and maximized state after leaving an unexpected OS/HTML5 fullscreen.
   * If an async unmaximize is still in flight, defers restoration until unmaximize settles so the delayed
   * unmaximize cannot undo the restored maximized state.
   */
  handleFullScreenLeave(): void {
    if (this.awaitingUnmaximize) return;
    const snapshot = this.pendingFullScreenRestoreSnapshot;
    if (!snapshot) return;
    if (this.state.phase !== 'normal' || !this.adapter.isAvailable() || this.adapter.isFullScreen()) {
      return;
    }
    this.pendingFullScreenRestoreSnapshot = null;
    this.restoreBoundsFromSnapshot(snapshot);
  }

  /**
   * Compensates if an OS unmaximize initiated by a timed-out enterMiniMode() finally arrives late
   * after we already rolled back / left fullscreen. Must be invoked before scheduleBoundsPersist().
   */
  handleNativeUnmaximize(): void {
    const pending = this.pendingLateUnmaximizeRestore;
    if (!pending) return;
    this.pendingLateUnmaximizeRestore = null;
    const now = this.options.now ? this.options.now() : Date.now();
    if (
      pending.gen !== this.windowGeneration ||
      now > pending.expiresAt ||
      this.state.phase !== 'normal' ||
      !this.adapter.isAvailable() ||
      this.adapter.isFullScreen()
    ) {
      return;
    }
    this.restoreBoundsFromSnapshot(pending.snapshot);
  }

  /**
   * Resets internal state when the BrowserWindow itself is destroyed.
   */
  handleWindowClosed(): void {
    this.windowGeneration += 1;
    this.intentSeq += 1;
    this.latestIntent = null;
    this.snapshot = null;
    this.pendingFullScreenRestoreSnapshot = null;
    this.pendingLateUnmaximizeRestore = null;
    this.awaitingUnmaximize = false;
    this.state = createInitialMiniWindowState();
  }

  private async enterMiniMode(slotIndex: number | undefined, gen: number, seq: number): Promise<void> {
    const isSuperseded = () =>
      gen !== this.windowGeneration ||
      this.latestIntent === null ||
      this.latestIntent.seq !== seq;
    if (!isValidMiniSlot(slotIndex, 4)) {
      this.commitState({
        ...this.state,
        error: '请选择正在播放的画面进入小窗',
      });
      return;
    }

    // Already in mini mode: switch active slot in place without resizing or flickering
    if (this.state.phase === 'mini') {
      if (this.state.slotIndex !== slotIndex) {
        this.commitState({
          ...this.state,
          slotIndex,
          error: undefined,
        });
      }
      return;
    }

    if (this.adapter.isFullScreen()) {
      if (!this.adapter.isPlayerFullScreen()) {
        this.commitState({
          ...this.state,
          error: '请先退出系统全屏后再进入小窗播放',
        });
        return;
      }
      this.commitState({
        active: false,
        phase: 'entering',
        slotIndex,
        alwaysOnTop: false,
      });
      const leaveTimeout = this.options.leaveFullScreenTimeoutMs ?? (this.adapter.isMac ? 1500 : 600);
      const waitPromise = this.adapter.waitForLeaveFullScreen(leaveTimeout);
      this.adapter.exitPlayerFullScreen();
      await waitPromise;
      if (isSuperseded()) {
        if (this.state.phase === 'entering' && gen === this.windowGeneration) {
          this.commitState({
            active: false,
            phase: 'normal',
            slotIndex: null,
            alwaysOnTop: false,
          });
        }
        return;
      }
      if (!this.adapter.isAvailable()) {
        this.resetInternalState();
        return;
      }
      if (this.adapter.isFullScreen()) {
        this.commitState({
          active: false,
          phase: 'normal',
          slotIndex: null,
          alwaysOnTop: false,
          error: '退出全屏超时，暂未进入小窗',
        });
        return;
      }
    } else {
      this.commitState({
        active: false,
        phase: 'entering',
        slotIndex,
        alwaysOnTop: false,
      });
    }

    // Clear any stale deferred restore snapshot once a fresh normal->mini transition starts
    this.pendingFullScreenRestoreSnapshot = null;

    // Capture stable pre-entry normal window snapshot BEFORE unmaximizing/shrinking
    const wasMaximized = this.adapter.isMaximized();
    const rawNormal =
      wasMaximized || this.adapter.isMinimized()
        ? this.adapter.getNormalBounds()
        : this.adapter.getBounds();
    const snapshot: MiniWindowNormalSnapshot = {
      normalBounds: {
        x: Math.round(rawNormal.x),
        y: Math.round(rawNormal.y),
        width: Math.max(NORMAL_WINDOW_MIN_WIDTH, Math.round(rawNormal.width)),
        height: Math.max(NORMAL_WINDOW_MIN_HEIGHT, Math.round(rawNormal.height)),
        isMaximized: wasMaximized,
      },
      wasMaximized,
      wasAlwaysOnTop: this.adapter.isAlwaysOnTop(),
      wasMaximizable: this.adapter.isMaximizable(),
      wasMinimizable: this.adapter.isMinimizable(),
      wasFullScreenable: this.adapter.isFullScreenable ? this.adapter.isFullScreenable() : true,
    };
    this.snapshot = snapshot;

    try {
      if (wasMaximized) {
        const unmaxTimeout = this.options.unmaximizeTimeoutMs ?? 400;
        const waitUnmax = this.adapter.waitForUnmaximize(unmaxTimeout);
        this.awaitingUnmaximize = true;
        this.adapter.unmaximize();
        let unmaximized = false;
        try {
          unmaximized = await waitUnmax;
        } finally {
          this.awaitingUnmaximize = false;
        }
        if (gen !== this.windowGeneration) return;
        if (!this.adapter.isAvailable()) {
          this.resetInternalState();
          return;
        }
        if (isSuperseded()) {
          // Intent was cancelled/superseded during unmaximize (e.g. unexpected fullscreen or renderer reset)
          if (this.adapter.isFullScreen()) {
            const restoreSnap = this.pendingFullScreenRestoreSnapshot ?? snapshot;
            this.pendingFullScreenRestoreSnapshot = restoreSnap;
            this.snapshot = null;
            this.restoreNonBoundsChrome(restoreSnap);
            if (!unmaximized && restoreSnap.wasMaximized) {
              this.armLateUnmaximizeRestore(restoreSnap, gen);
            }
          } else if (this.pendingFullScreenRestoreSnapshot) {
            // Fullscreen already ended while unmaximize was in flight
            const deferred = this.pendingFullScreenRestoreSnapshot;
            this.pendingFullScreenRestoreSnapshot = null;
            this.snapshot = null;
            if (!unmaximized && this.adapter.isMaximized()) {
              // Timed out while still maximized: restore chrome now and arm late-unmaximize compensation
              this.restoreNonBoundsChrome(deferred);
              this.armLateUnmaximizeRestore(deferred, gen);
            } else {
              this.restoreFromSnapshot(deferred);
            }
          } else if (this.snapshot === snapshot) {
            this.snapshot = null;
            if (!unmaximized && this.adapter.isMaximized()) {
              this.restoreNonBoundsChrome(snapshot);
              this.armLateUnmaximizeRestore(snapshot, gen);
            } else {
              this.restoreFromSnapshot(snapshot);
            }
          }
          if (this.state.phase !== 'normal') {
            this.commitState({
              active: false,
              phase: 'normal',
              slotIndex: null,
              alwaysOnTop: false,
            });
          }
          return;
        }
        if (this.adapter.isFullScreen()) {
          const restoreSnap = this.pendingFullScreenRestoreSnapshot ?? snapshot;
          this.pendingFullScreenRestoreSnapshot = restoreSnap;
          this.snapshot = null;
          this.restoreNonBoundsChrome(restoreSnap);
          if (!unmaximized && restoreSnap.wasMaximized) {
            this.armLateUnmaximizeRestore(restoreSnap, gen);
          }
          this.commitState({
            active: false,
            phase: 'normal',
            slotIndex: null,
            alwaysOnTop: false,
          });
          return;
        }
        if (!unmaximized || this.adapter.isMaximized()) {
          this.snapshot = null;
          if (this.adapter.isMaximized()) {
            this.armLateUnmaximizeRestore(snapshot, gen);
          }
          this.commitState({
            active: false,
            phase: 'normal',
            slotIndex: null,
            alwaysOnTop: false,
            error: '窗口取消最大化超时，暂未进入小窗',
          });
          return;
        }
      }
      if (isSuperseded()) {
        if (gen === this.windowGeneration && this.snapshot === snapshot) {
          this.restoreFromSnapshot(snapshot);
          this.snapshot = null;
          this.commitState({
            active: false,
            phase: 'normal',
            slotIndex: null,
            alwaysOnTop: false,
          });
        }
        return;
      }
      if (!this.adapter.isAvailable()) {
        this.resetInternalState();
        return;
      }
      if (this.adapter.isFullScreen()) {
        this.pendingFullScreenRestoreSnapshot = snapshot;
        this.snapshot = null;
        this.restoreNonBoundsChrome(snapshot);
        this.commitState({
          active: false,
          phase: 'normal',
          slotIndex: null,
          alwaysOnTop: false,
        });
        return;
      }

      const fallbackWorkArea = this.adapter.getCurrentDisplayWorkArea();
      const allWorkAreas = this.adapter.getAllDisplayWorkAreas();
      const targetBounds = sanitizeMiniBounds(
        this.adapter.getSavedMiniBounds(),
        allWorkAreas,
        fallbackWorkArea
      );

      this.adapter.setMinimumSize(MINI_WINDOW_MIN_WIDTH, MINI_WINDOW_MIN_HEIGHT);
      if (this.adapter.isMac) {
        this.adapter.setFullScreenable?.(false);
        this.adapter.setWindowButtonVisibility?.(false);
      } else {
        this.adapter.setMaximizable(false);
        this.adapter.applyWindowChrome('mini');
      }

      this.adapter.setBounds({
        x: targetBounds.x ?? fallbackWorkArea.x,
        y: targetBounds.y ?? fallbackWorkArea.y,
        width: targetBounds.width,
        height: targetBounds.height,
      });
      this.adapter.saveMiniBounds(targetBounds);

      this.adapter.setAlwaysOnTop(true, 'floating');
      const confirmedTop = this.adapter.isAlwaysOnTop();

      this.commitState({
        active: true,
        phase: 'mini',
        slotIndex,
        alwaysOnTop: confirmedTop,
      });
    } catch {
      this.restoreFromSnapshot(snapshot);
      this.snapshot = null;
      this.commitState({
        active: false,
        phase: 'normal',
        slotIndex: null,
        alwaysOnTop: false,
        error: '切换小窗模式失败，已恢复正常窗口',
      });
    }
  }

  private async exitMiniMode(): Promise<void> {
    const snapshot = this.snapshot;
    if (this.state.phase === 'normal' && !snapshot) {
      return;
    }

    if (this.state.phase === 'mini') {
      this.captureCurrentMiniBounds();
    }

    this.commitState({
      active: false,
      phase: 'leaving',
      slotIndex: null,
      alwaysOnTop: false,
    });

    if (snapshot && this.adapter.isAvailable()) {
      if (this.adapter.isFullScreen()) {
        // Window already entered OS/HTML5 fullscreen before exitMiniMode ran:
        // restore chrome now and defer bounds/maximize restoration until leave-full-screen.
        this.pendingFullScreenRestoreSnapshot = snapshot;
        this.restoreNonBoundsChrome(snapshot);
      } else {
        this.restoreFromSnapshot(snapshot);
      }
    }

    this.snapshot = null;
    this.commitState({
      active: false,
      phase: 'normal',
      slotIndex: null,
      alwaysOnTop: false,
    });
  }

  private restoreNonBoundsChrome(snapshot: MiniWindowNormalSnapshot | null): void {
    try {
      this.adapter.setAspectRatio?.(0);
    } catch {
      // Ignore if unsupported
    }
    this.adapter.setMinimumSize(NORMAL_WINDOW_MIN_WIDTH, NORMAL_WINDOW_MIN_HEIGHT);
    if (this.adapter.isMac) {
      if (snapshot) this.adapter.setFullScreenable?.(snapshot.wasFullScreenable);
      this.adapter.setWindowButtonVisibility?.(true);
    } else if (snapshot) {
      this.adapter.setMaximizable(snapshot.wasMaximizable);
      this.adapter.setMinimizable(snapshot.wasMinimizable);
      this.adapter.applyWindowChrome('normal');
    }
    if (snapshot) {
      this.adapter.setAlwaysOnTop(snapshot.wasAlwaysOnTop, 'screen-saver');
    }
  }

  private restoreBoundsFromSnapshot(snapshot: MiniWindowNormalSnapshot): void {
    // Re-validate normal bounds against current displays before restoring (handles unplugged secondary monitors)
    // Always restore normal bounds BEFORE maximizing so subsequent unmaximize returns to normalBounds
    const displays = this.adapter.getAllDisplayWorkAreas();
    const fallback = this.adapter.getCurrentDisplayWorkArea();
    const b = sanitizeNormalBounds(snapshot.normalBounds, displays, fallback);
    this.adapter.setMinimumSize(NORMAL_WINDOW_MIN_WIDTH, NORMAL_WINDOW_MIN_HEIGHT);
    if (typeof b.x === 'number' && typeof b.y === 'number') {
      this.adapter.setBounds({
        x: b.x,
        y: b.y,
        width: b.width,
        height: b.height,
      });
    }
    if (snapshot.wasMaximized) {
      this.adapter.maximize();
    }
  }

  private restoreFromSnapshot(snapshot: MiniWindowNormalSnapshot): void {
    this.restoreNonBoundsChrome(snapshot);
    this.restoreBoundsFromSnapshot(snapshot);
  }

  private armLateUnmaximizeRestore(snapshot: MiniWindowNormalSnapshot, gen: number): void {
    const now = this.options.now ? this.options.now() : Date.now();
    const graceMs = this.options.lateUnmaximizeGraceMs ?? 1500;
    this.pendingLateUnmaximizeRestore = {
      snapshot,
      gen,
      expiresAt: now + graceMs,
    };
  }

  private resetInternalState(): void {
    this.snapshot = null;
    this.pendingFullScreenRestoreSnapshot = null;
    this.pendingLateUnmaximizeRestore = null;
    this.awaitingUnmaximize = false;
    this.commitState(createInitialMiniWindowState());
  }

  private commitState(next: MiniWindowState): void {
    this.state = next;
    try {
      this.adapter.onStateChanged({ ...next });
    } catch {
      // Isolate listener errors
    }
  }
}
