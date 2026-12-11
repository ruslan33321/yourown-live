import { isValidLayoutMode, LAYOUT_CONFIGS } from './platforms';
import type { AppSettings } from './types';

export const MAX_PANE_SLOTS = 4;
export const MIN_STAGE_DOCK_SLOTS = 1;
export const DEFAULT_STAGE_DOCK_SLOTS = 3;
export const MAX_STAGE_DOCK_SLOTS = MAX_PANE_SLOTS - 1;
export const DEFAULT_STAGE_ROW_RATIO = 74;
export const MIN_STAGE_ROW_RATIO = 45;
export const MAX_STAGE_ROW_RATIO = 85;

export function clampStageDockCount(count: unknown): number {
  if (typeof count !== 'number' || !Number.isFinite(count)) return DEFAULT_STAGE_DOCK_SLOTS;
  return Math.max(MIN_STAGE_DOCK_SLOTS, Math.min(MAX_STAGE_DOCK_SLOTS, Math.trunc(count)));
}

export function clampStageRowRatio(ratio: unknown): number {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return DEFAULT_STAGE_ROW_RATIO;
  return Math.max(MIN_STAGE_ROW_RATIO, Math.min(MAX_STAGE_ROW_RATIO, ratio));
}

export function getVisibleSlotCount(settings: Pick<AppSettings, 'layout' | 'stageDockCount'>): number {
  if (settings.layout === 'stage') return 1 + clampStageDockCount(settings.stageDockCount);
  return isValidLayoutMode(settings.layout) ? LAYOUT_CONFIGS[settings.layout].count : 2;
}

function isVisibleSlot(slotIndex: unknown, visibleCount: number): slotIndex is number {
  return typeof slotIndex === 'number' && Number.isInteger(slotIndex) && slotIndex >= 0 && slotIndex < visibleCount;
}

export function resolveStageMainSlotIndex(
  settings: Pick<AppSettings, 'layout' | 'stageDockCount' | 'stageMainSlotIndex'>
): number {
  const { stageMainSlotIndex } = settings;
  return isVisibleSlot(stageMainSlotIndex, getVisibleSlotCount(settings)) ? stageMainSlotIndex : 0;
}

export function syncStageDockOrder(
  prevOrder: ReadonlyArray<number>,
  visibleCount: number,
  mainSlotIndex: number,
  swappedFromMain?: number
): number[] {
  const swapIndex = isVisibleSlot(swappedFromMain, visibleCount) && swappedFromMain !== mainSlotIndex
    ? prevOrder.indexOf(mainSlotIndex)
    : -1;
  const order = new Set<number>();
  prevOrder.forEach((previousSlot, index) => {
    if (swapIndex !== -1 && previousSlot === swappedFromMain) return;
    const slot = index === swapIndex ? swappedFromMain : previousSlot;
    if (isVisibleSlot(slot, visibleCount) && slot !== mainSlotIndex) order.add(slot);
  });
  for (let slot = 0; slot < visibleCount; slot++) {
    if (slot !== mainSlotIndex) order.add(slot);
  }
  return [...order];
}

export function promoteStageMainInSettings(
  prev: AppSettings,
  targetSlot: number
): { settings: AppSettings; promoted: boolean; prevMain: number; nextMain: number } {
  const prevMain = resolveStageMainSlotIndex(prev);
  if (prev.layout !== 'stage' || !isVisibleSlot(targetSlot, getVisibleSlotCount(prev)) || targetSlot === prevMain) {
    return { settings: prev, promoted: false, prevMain, nextMain: prevMain };
  }
  const panes = prev.panes.map((pane) => {
    if (pane.slotIndex === targetSlot) return { ...pane, muted: false };
    if (pane.slotIndex === prevMain) return { ...pane, muted: true };
    return pane;
  });
  return {
    settings: {
      ...prev,
      panes,
      stageMainSlotIndex: targetSlot,
      soloSlotIndex: prev.soloSlotIndex === null ? null : targetSlot,
    },
    promoted: true,
    prevMain,
    nextMain: targetSlot,
  };
}

export function resizeStageDockInSettings(
  prev: AppSettings,
  nextDockCount: number,
  prevDockOrder: ReadonlyArray<number>
): {
  settings: AppSettings;
  dockOrder: number[];
  nextVisibleCount: number;
  migratedSlots: { from: number; to: number } | null;
} {
  const stageDockCount = clampStageDockCount(nextDockCount);
  const nextVisibleCount = 1 + stageDockCount;
  const prevMain = resolveStageMainSlotIndex(prev);
  let stageMainSlotIndex = prevMain;
  let migratedSlots: { from: number; to: number } | null = null;
  let { panes, soloSlotIndex } = prev;

  if (nextVisibleCount < getVisibleSlotCount(prev) && prevMain >= nextVisibleCount) {
    const destSlot = panes.slice(0, nextVisibleCount).find((pane) => !pane.url)?.slotIndex
      ?? [...prevDockOrder].reverse().find((slot) => isVisibleSlot(slot, nextVisibleCount))
      ?? 0;
    panes = [...panes];
    panes[destSlot] = { ...prev.panes[prevMain], slotIndex: destSlot };
    panes[prevMain] = { ...prev.panes[destSlot], slotIndex: prevMain };
    stageMainSlotIndex = destSlot;
    migratedSlots = { from: prevMain, to: destSlot };
    if (soloSlotIndex === prevMain) soloSlotIndex = destSlot;
    else if (soloSlotIndex === destSlot) soloSlotIndex = null;
  }

  if (soloSlotIndex !== null && soloSlotIndex >= nextVisibleCount) soloSlotIndex = null;
  return {
    settings: { ...prev, stageDockCount, stageMainSlotIndex, panes, soloSlotIndex },
    dockOrder: syncStageDockOrder(prevDockOrder, nextVisibleCount, stageMainSlotIndex),
    nextVisibleCount,
    migratedSlots,
  };
}
