import { getVisibleSlotCount, resolveStageMainSlotIndex } from './stage-layout';
import type {
  AppSettings,
  DanmakuArea,
  MiniWindowBounds,
  MiniWindowPhase,
  MiniWindowState,
  WindowBounds,
} from './types';

export const NORMAL_WINDOW_MIN_WIDTH = 980;
export const NORMAL_WINDOW_MIN_HEIGHT = 620;

export const MINI_WINDOW_DEFAULT_WIDTH = 480;
export const MINI_WINDOW_DEFAULT_HEIGHT = 270;
export const MINI_WINDOW_MIN_WIDTH = 320;
export const MINI_WINDOW_MIN_HEIGHT = 180;
export const MINI_WINDOW_MARGIN = 20;

export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MiniTargetResolutionOptions {
  requestedSlotIndex?: number | null;
  fullscreenSlotIndex?: number | null;
  maximizedSlotIndex?: number | null;
  activeSlotIndex?: number;
  castSuspendedSlotIndex?: number | null;
}

export interface MiniTargetResolution {
  slotIndex: number | null;
  reason?: 'empty' | 'cast-suspended';
}

export interface MiniAudioOverride {
  muted: boolean;
  volume: number;
}

export type MiniControlDensity = 'compact' | 'medium' | 'wide';

export function createInitialMiniWindowState(): MiniWindowState {
  return {
    active: false,
    phase: 'normal',
    slotIndex: null,
    alwaysOnTop: false,
  };
}

export function isValidMiniSlot(slot: unknown, visibleSlotCount = 4): slot is number {
  return (
    typeof slot === 'number' &&
    Number.isInteger(slot) &&
    slot >= 0 &&
    slot < Math.max(0, Math.min(4, visibleSlotCount))
  );
}

/**
 * Resolves which visible pane slot should enter mini-window playback.
 * Explicit clicks strictly validate the requested slot; global entry (TopBar / P / Tray)
 * follows: fullscreen > maximized > stage main / active > first playable visible slot.
 */
export function resolveMiniTargetSlot(
  settings: Pick<AppSettings, 'layout' | 'stageDockCount' | 'stageMainSlotIndex' | 'panes'>,
  options: MiniTargetResolutionOptions = {}
): MiniTargetResolution {
  const visibleCount = getVisibleSlotCount(settings);
  const castSuspended = options.castSuspendedSlotIndex ?? null;

  const inspectSlot = (slot: number | null | undefined): 'ok' | 'empty' | 'cast-suspended' => {
    if (!isValidMiniSlot(slot, visibleCount)) return 'empty';
    const pane = settings.panes[slot];
    if (!pane?.url) return 'empty';
    if (castSuspended === slot) return 'cast-suspended';
    return 'ok';
  };

  if (options.requestedSlotIndex !== undefined && options.requestedSlotIndex !== null) {
    const status = inspectSlot(options.requestedSlotIndex);
    if (status === 'ok') return { slotIndex: options.requestedSlotIndex };
    return { slotIndex: null, reason: status };
  }

  const stageMain = settings.layout === 'stage' ? resolveStageMainSlotIndex(settings) : null;
  const preferredOrder: Array<number | null | undefined> = [
    options.fullscreenSlotIndex,
    options.maximizedSlotIndex,
    stageMain,
    options.activeSlotIndex,
  ];
  for (let i = 0; i < visibleCount; i += 1) {
    preferredOrder.push(i);
  }

  const seen = new Set<number>();
  let sawCastSuspended = false;

  for (const candidate of preferredOrder) {
    if (!isValidMiniSlot(candidate, visibleCount) || seen.has(candidate)) continue;
    seen.add(candidate);
    const status = inspectSlot(candidate);
    if (status === 'ok') return { slotIndex: candidate };
    if (status === 'cast-suspended') sawCastSuspended = true;
  }

  return {
    slotIndex: null,
    reason: sawCastSuspended ? 'cast-suspended' : 'empty',
  };
}

function clampRectSize(
  rawWidth: number,
  rawHeight: number,
  workArea: DisplayWorkArea
): { width: number; height: number } {
  const maxW = Math.max(1, Math.round(workArea.width));
  const maxH = Math.max(1, Math.round(workArea.height));
  const minW = Math.min(MINI_WINDOW_MIN_WIDTH, maxW);
  const minH = Math.min(MINI_WINDOW_MIN_HEIGHT, maxH);
  const width = Math.max(minW, Math.min(maxW, Math.round(rawWidth)));
  const height = Math.max(minH, Math.min(maxH, Math.round(rawHeight)));
  return { width, height };
}

/**
 * Computes default bottom-right floating mini-window bounds inside a display's workArea.
 */
export function computeDefaultMiniBounds(workArea: DisplayWorkArea): MiniWindowBounds {
  const maxW = Math.max(1, Math.round(workArea.width));
  const maxH = Math.max(1, Math.round(workArea.height));
  const marginX = maxW > MINI_WINDOW_MIN_WIDTH + MINI_WINDOW_MARGIN * 2 ? MINI_WINDOW_MARGIN : 0;
  const marginY = maxH > MINI_WINDOW_MIN_HEIGHT + MINI_WINDOW_MARGIN * 2 ? MINI_WINDOW_MARGIN : 0;
  const { width, height } = clampRectSize(
    Math.min(MINI_WINDOW_DEFAULT_WIDTH, maxW - marginX * 2),
    Math.min(MINI_WINDOW_DEFAULT_HEIGHT, maxH - marginY * 2),
    workArea
  );
  const x = Math.round(workArea.x + Math.max(0, maxW - width - marginX));
  const y = Math.round(workArea.y + Math.max(0, maxH - height - marginY));
  return { x, y, width, height };
}

function intersectionArea(
  rect: { x: number; y: number; width: number; height: number },
  area: DisplayWorkArea
): { width: number; height: number; area: number } {
  const left = Math.max(rect.x, area.x);
  const top = Math.max(rect.y, area.y);
  const right = Math.min(rect.x + rect.width, area.x + area.width);
  const bottom = Math.min(rect.y + rect.height, area.y + area.height);
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  return { width, height, area: width * height };
}

/**
 * Validates and clamps saved mini-window bounds against current displays.
 * If the saved display was disconnected or no longer overlaps meaningfully,
 * falls back cleanly into `fallbackWorkArea` while keeping valid saved size.
 */
export function sanitizeMiniBounds(
  saved: MiniWindowBounds | undefined,
  displays: ReadonlyArray<DisplayWorkArea>,
  fallbackWorkArea: DisplayWorkArea
): MiniWindowBounds {
  if (
    !saved ||
    typeof saved.width !== 'number' ||
    typeof saved.height !== 'number' ||
    !Number.isFinite(saved.width) ||
    !Number.isFinite(saved.height) ||
    saved.width <= 0 ||
    saved.height <= 0
  ) {
    return computeDefaultMiniBounds(fallbackWorkArea);
  }

  const candidateDisplays = displays.length > 0 ? displays : [fallbackWorkArea];
  const hasCoords =
    typeof saved.x === 'number' &&
    typeof saved.y === 'number' &&
    Number.isFinite(saved.x) &&
    Number.isFinite(saved.y);

  if (!hasCoords) {
    const { width, height } = clampRectSize(saved.width, saved.height, fallbackWorkArea);
    const maxW = Math.max(1, Math.round(fallbackWorkArea.width));
    const maxH = Math.max(1, Math.round(fallbackWorkArea.height));
    const marginX = maxW > width + MINI_WINDOW_MARGIN * 2 ? MINI_WINDOW_MARGIN : 0;
    const marginY = maxH > height + MINI_WINDOW_MARGIN * 2 ? MINI_WINDOW_MARGIN : 0;
    return {
      x: Math.round(fallbackWorkArea.x + Math.max(0, maxW - width - marginX)),
      y: Math.round(fallbackWorkArea.y + Math.max(0, maxH - height - marginY)),
      width,
      height,
    };
  }

  const probeRect = {
    x: Math.round(saved.x!),
    y: Math.round(saved.y!),
    width: Math.max(MINI_WINDOW_MIN_WIDTH, Math.round(saved.width)),
    height: Math.max(MINI_WINDOW_MIN_HEIGHT, Math.round(saved.height)),
  };

  let bestDisplay: DisplayWorkArea | null = null;
  let bestArea = 0;
  for (const wa of candidateDisplays) {
    const overlap = intersectionArea(probeRect, wa);
    if (overlap.width >= 80 && overlap.height >= 48 && overlap.area > bestArea) {
      bestArea = overlap.area;
      bestDisplay = wa;
    }
  }

  if (!bestDisplay) {
    const { width, height } = clampRectSize(saved.width, saved.height, fallbackWorkArea);
    const maxW = Math.max(1, Math.round(fallbackWorkArea.width));
    const maxH = Math.max(1, Math.round(fallbackWorkArea.height));
    const marginX = maxW > width + MINI_WINDOW_MARGIN * 2 ? MINI_WINDOW_MARGIN : 0;
    const marginY = maxH > height + MINI_WINDOW_MARGIN * 2 ? MINI_WINDOW_MARGIN : 0;
    return {
      x: Math.round(fallbackWorkArea.x + Math.max(0, maxW - width - marginX)),
      y: Math.round(fallbackWorkArea.y + Math.max(0, maxH - height - marginY)),
      width,
      height,
    };
  }

  const { width, height } = clampRectSize(saved.width, saved.height, bestDisplay);
  const maxX = Math.round(bestDisplay.x + Math.max(0, bestDisplay.width - width));
  const maxY = Math.round(bestDisplay.y + Math.max(0, bestDisplay.height - height));
  const x = Math.max(Math.round(bestDisplay.x), Math.min(maxX, Math.round(saved.x!)));
  const y = Math.max(Math.round(bestDisplay.y), Math.min(maxY, Math.round(saved.y!)));
  return { x, y, width, height };
}

/**
 * Validates normal window bounds against currently available displays (e.g. when restoring
 * from mini mode after a secondary monitor was unplugged).
 */
export function sanitizeNormalBounds(
  saved: WindowBounds,
  displays: ReadonlyArray<DisplayWorkArea>,
  fallbackWorkArea: DisplayWorkArea
): WindowBounds {
  const candidateDisplays = displays.length > 0 ? displays : [fallbackWorkArea];
  const rawW = Number.isFinite(saved.width) ? Math.round(saved.width) : 1480;
  const rawH = Number.isFinite(saved.height) ? Math.round(saved.height) : 920;

  const hasCoords =
    typeof saved.x === 'number' &&
    typeof saved.y === 'number' &&
    Number.isFinite(saved.x) &&
    Number.isFinite(saved.y);

  if (hasCoords) {
    const probeRect = {
      x: Math.round(saved.x!),
      y: Math.round(saved.y!),
      width: Math.max(NORMAL_WINDOW_MIN_WIDTH, rawW),
      height: Math.max(NORMAL_WINDOW_MIN_HEIGHT, rawH),
    };
    let bestDisplay: DisplayWorkArea | null = null;
    let bestArea = 0;
    for (const wa of candidateDisplays) {
      const overlap = intersectionArea(probeRect, wa);
      if (overlap.width >= 80 && overlap.height >= 60 && overlap.area > bestArea) {
        bestArea = overlap.area;
        bestDisplay = wa;
      }
    }
    if (bestDisplay) {
      const maxW = Math.max(1, Math.round(bestDisplay.width));
      const maxH = Math.max(1, Math.round(bestDisplay.height));
      const width = Math.max(Math.min(NORMAL_WINDOW_MIN_WIDTH, maxW), Math.min(maxW, rawW));
      const height = Math.max(Math.min(NORMAL_WINDOW_MIN_HEIGHT, maxH), Math.min(maxH, rawH));
      const maxX = Math.round(bestDisplay.x + Math.max(0, maxW - width));
      const maxY = Math.round(bestDisplay.y + Math.max(0, maxH - height));
      return {
        x: Math.max(Math.round(bestDisplay.x), Math.min(maxX, Math.round(saved.x!))),
        y: Math.max(Math.round(bestDisplay.y), Math.min(maxY, Math.round(saved.y!))),
        width,
        height,
        isMaximized: Boolean(saved.isMaximized),
      };
    }
  }

  const maxW = Math.max(1, Math.round(fallbackWorkArea.width));
  const maxH = Math.max(1, Math.round(fallbackWorkArea.height));
  const width = Math.max(Math.min(NORMAL_WINDOW_MIN_WIDTH, maxW), Math.min(maxW, rawW));
  const height = Math.max(Math.min(NORMAL_WINDOW_MIN_HEIGHT, maxH), Math.min(maxH, rawH));
  const x = Math.round(fallbackWorkArea.x + Math.max(0, (maxW - width) / 2));
  const y = Math.round(fallbackWorkArea.y + Math.max(0, (maxH - height) / 2));
  return {
    x,
    y,
    width,
    height,
    isMaximized: Boolean(saved.isMaximized),
  };
}

export function shouldCaptureNormalWindowBounds(
  phase: MiniWindowPhase,
  flags: { isFullScreen: boolean; isMinimized: boolean }
): boolean {
  return phase === 'normal' && !flags.isFullScreen && !flags.isMinimized;
}

export function shouldCaptureMiniWindowBounds(
  phase: MiniWindowPhase,
  flags: { isFullScreen: boolean; isMinimized: boolean; isMaximized?: boolean }
): boolean {
  return phase === 'mini' && !flags.isFullScreen && !flags.isMinimized && !flags.isMaximized;
}

export function resolveMiniPaneState(
  slotIndex: number,
  miniSlotIndex: number | null,
  base: {
    isMaximized: boolean;
    isHiddenByMaximize: boolean;
    isPlayerFullscreen: boolean;
    isHiddenByFullscreen: boolean;
    bossHidden: boolean;
    stageRole?: 'main' | 'dock';
  }
): {
  isMiniTarget: boolean;
  isHiddenByMini: boolean;
  isObscured: boolean;
  compactDock: boolean;
} {
  const isMiniActive = miniSlotIndex !== null;
  const isMiniTarget = isMiniActive && miniSlotIndex === slotIndex;
  const isHiddenByMini = isMiniActive && miniSlotIndex !== slotIndex;

  if (isMiniActive) {
    return {
      isMiniTarget,
      isHiddenByMini,
      isObscured: base.bossHidden || isHiddenByMini,
      compactDock: false,
    };
  }

  return {
    isMiniTarget: false,
    isHiddenByMini: false,
    isObscured: base.bossHidden || base.isHiddenByMaximize || base.isHiddenByFullscreen,
    compactDock: base.stageRole === 'dock' && !base.isMaximized && !base.isPlayerFullscreen,
  };
}

/**
 * Resolves effective mute & volume for a pane, applying the runtime-only mini-window audio overlay
 * so muting/adjusting volume inside mini mode never mutates user's persisted solo/mute settings.
 */
export function resolveMiniAudioState(
  slotIndex: number,
  settings: Pick<AppSettings, 'globalMuted' | 'soloSlotIndex' | 'panes'>,
  options: {
    miniSlotIndex: number | null;
    miniOverride: MiniAudioOverride | null;
    bossHidden: boolean;
  }
): { effectiveMuted: boolean; effectiveVolume: number } {
  const pane = settings.panes[slotIndex];
  const baseVolume = Math.max(0, Math.min(1, Number.isFinite(pane?.volume) ? pane!.volume! : 1));
  const baseMuted =
    settings.globalMuted ||
    (settings.soloSlotIndex !== null
      ? settings.soloSlotIndex !== slotIndex
      : Boolean(pane?.muted));

  if (options.miniSlotIndex === null) {
    return {
      effectiveMuted: options.bossHidden || baseMuted,
      effectiveVolume: baseVolume,
    };
  }

  if (options.miniSlotIndex !== slotIndex) {
    return {
      effectiveMuted: true,
      effectiveVolume: baseVolume,
    };
  }

  const override = options.miniOverride;
  const effectiveVolume = override
    ? Math.max(0, Math.min(1, Number.isFinite(override.volume) ? override.volume : baseVolume))
    : baseVolume;
  const effectiveMuted = options.bossHidden || (override ? override.muted : baseMuted);

  return { effectiveMuted, effectiveVolume };
}

export function resolveMiniControlDensity(width: number): MiniControlDensity {
  if (!Number.isFinite(width) || width < 400) return 'compact';
  if (width < 560) return 'medium';
  return 'wide';
}

/**
 * Caps scroll danmaku area to the top third (~34%) inside mini mode so floating video remains clear,
 * without overwriting the user's persisted normal-mode danmaku area.
 */
export function resolveMiniDanmakuArea(area: DanmakuArea, miniMode: boolean): DanmakuArea {
  if (!miniMode) return area;
  return 'third';
}

/**
 * Tracks boss-key visibility with a monotonic event sequence so a slow initial IPC snapshot
 * fetched during renderer boot can never overwrite a newer live boss-key event.
 */
export class BossVisibilityCoordinator {
  private eventSeq = 0;
  private bossHidden = false;

  getBossHidden(): boolean {
    return this.bossHidden;
  }

  captureSnapshotToken(): number {
    return this.eventSeq;
  }

  applyInitialSnapshot(token: number, bossHidden: boolean): boolean {
    if (token !== this.eventSeq) return false;
    this.bossHidden = Boolean(bossHidden);
    return true;
  }

  applyLiveEvent(bossHidden: boolean): boolean {
    this.eventSeq += 1;
    this.bossHidden = Boolean(bossHidden);
    return this.bossHidden;
  }
}

/**
 * Computes which slot should become active after exiting mini mode or fullscreen,
 * ensuring keyboard actions (M / R) always target a visible pane when a split was maximized.
 */
export function resolveActiveSlotAfterOverlayExit(
  currentSlotIndex: number,
  maximizedSlotIndex: number | null,
  visibleSlotCount: number
): number {
  if (
    maximizedSlotIndex !== null &&
    Number.isInteger(maximizedSlotIndex) &&
    maximizedSlotIndex >= 0 &&
    maximizedSlotIndex < visibleSlotCount
  ) {
    return maximizedSlotIndex;
  }
  return currentSlotIndex;
}
