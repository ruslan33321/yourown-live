import { clampDanmakuFontSize, clampDanmakuSpeed } from '../shared/danmaku-layout';
import { isLivePlatform, isSafeChannelId, isValidLiveRoomId } from '../shared/platforms';
import { clampStageRowRatio } from '../shared/stage-layout';
import type { ChannelPlatform, DanmakuArea, DanmakuMode, PadLayoutMode, PadSlotPlayRef, VideoFitMode } from '../shared/types';

export const PAD_WORKSPACE_KEY = 'yl_pad_workspace_v1';
export const PAD_SLOT_INDICES = [0, 1, 2] as const;
type SlotIndex = typeof PAD_SLOT_INDICES[number];

export interface PadSlotPrefs {
  playRef: PadSlotPlayRef | null;
  preferredQualityId?: string;
  preferredLineId?: string;
  muted: boolean;
  volume: number;
  fitMode: VideoFitMode;
  danmakuEnabled: boolean;
}

export interface PadDanmakuPrefs {
  danmakuArea: DanmakuArea;
  danmakuOpacity: number;
  danmakuFontSize: number;
  danmakuSpeed: number;
  danmakuMode: DanmakuMode;
  danmakuBlockKeywords: string[];
  danmakuShowSuperChat: boolean;
}

export interface PadWorkspace extends PadDanmakuPrefs {
  layout: PadLayoutMode;
  stageDockCount: 1 | 2;
  stageMainSlotIndex: SlotIndex;
  stageRowRatio: number;
  splitRatio: number;
  soloSlotIndex: number | null;
  globalMuted: boolean;
  slots: PadSlotPrefs[];
}

type StorageAccess = Pick<Storage, 'getItem' | 'setItem'>;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(max, value)) : fallback;
}

export function clampPadSplitRatio(value: unknown): number {
  return clamp(value, 25, 75, 50);
}

export function getPadVisibleCount({ layout, stageDockCount }: Pick<PadWorkspace, 'layout' | 'stageDockCount'>): number {
  if (layout === 'stage') return stageDockCount + 1;
  return layout === 'single' ? 1 : 2;
}

export function isPadSlotIndex(value: unknown): value is SlotIndex {
  return value === 0 || value === 1 || value === 2;
}

function projectPlayRef(value: unknown, channelIds?: ReadonlySet<string>): PadSlotPlayRef | null {
  const ref = record(value);
  if (ref.kind === 'channel' && isSafeChannelId(ref.channelId) && (!channelIds || channelIds.has(ref.channelId))) {
    return { kind: 'channel', channelId: ref.channelId };
  }
  const platform = ref.platform as ChannelPlatform;
  if (ref.kind !== 'room' || !isLivePlatform(platform) || !isValidLiveRoomId(platform, ref.roomId) ||
    ref.roomId.toLowerCase() === 'home') return null;
  if (ref.roomRef === undefined) return { kind: 'room', platform, roomId: ref.roomId };
  if (typeof ref.roomRef !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(ref.roomRef)) return null;
  return { kind: 'room', platform, roomId: ref.roomId, roomRef: ref.roomRef };
}

function optionId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\w.:-]{1,96}$/.test(value) && !/xsec_token/i.test(value) ? value : undefined;
}

export function sanitizePadWorkspace(raw: unknown, channelIds?: ReadonlySet<string>): PadWorkspace {
  const input = record(raw);
  const { layout, stageMainSlotIndex, soloSlotIndex } = input;
  const safeLayout = layout === 'split-h' || layout === 'split-v' || layout === 'stage' ? layout : 'single';
  const stageDockCount = Math.trunc(clamp(input.stageDockCount, 1, 2, 1)) === 2 ? 2 : 1;
  const visibleCount = getPadVisibleCount({ layout: safeLayout, stageDockCount });
  const slots = Array.isArray(input.slots) ? input.slots : [];
  const keywords = Array.isArray(input.danmakuBlockKeywords) ? input.danmakuBlockKeywords : [];
  return {
    layout: safeLayout,
    stageDockCount,
    stageMainSlotIndex: isPadSlotIndex(stageMainSlotIndex) && stageMainSlotIndex < visibleCount ? stageMainSlotIndex : 0,
    stageRowRatio: clampStageRowRatio(input.stageRowRatio),
    splitRatio: clampPadSplitRatio(input.splitRatio),
    soloSlotIndex: isPadSlotIndex(soloSlotIndex) && soloSlotIndex < visibleCount ? soloSlotIndex : null,
    globalMuted: input.globalMuted === true,
    slots: PAD_SLOT_INDICES.map((index) => {
      const slot = record(slots[index]);
      const playRef = projectPlayRef(slot.playRef, channelIds);
      const preferredQualityId = playRef && optionId(slot.preferredQualityId);
      const preferredLineId = playRef && optionId(slot.preferredLineId);
      return {
        playRef,
        ...(preferredQualityId ? { preferredQualityId } : {}),
        ...(preferredLineId ? { preferredLineId } : {}),
        muted: typeof slot.muted === 'boolean' ? slot.muted : index > 0,
        volume: clamp(slot.volume, 0, 1, 1),
        fitMode: slot.fitMode === 'cover' ? 'cover' : 'contain',
        danmakuEnabled: slot.danmakuEnabled !== false,
      };
    }),
    danmakuArea: input.danmakuArea === 'third' || input.danmakuArea === 'full' ? input.danmakuArea : 'half',
    danmakuOpacity: clamp(input.danmakuOpacity, 0.15, 1, 0.85),
    danmakuFontSize: clampDanmakuFontSize(input.danmakuFontSize),
    danmakuSpeed: clampDanmakuSpeed(input.danmakuSpeed),
    danmakuMode: input.danmakuMode === 'chat' ? 'chat' : 'scroll',
    danmakuBlockKeywords: [...new Set(keywords.flatMap((word: unknown) =>
      typeof word === 'string' && word.trim() ? [word.trim().slice(0, 128)] : [],
    ))].slice(0, 100),
    danmakuShowSuperChat: input.danmakuShowSuperChat !== false,
  };
}

export function loadPadWorkspace(storage?: StorageAccess): PadWorkspace {
  try {
    return sanitizePadWorkspace(JSON.parse((storage ?? localStorage).getItem(PAD_WORKSPACE_KEY) ?? 'null'));
  } catch {
    return sanitizePadWorkspace(null);
  }
}

export function savePadWorkspace(workspace: PadWorkspace, storage?: StorageAccess): void {
  try {
    (storage ?? localStorage).setItem(PAD_WORKSPACE_KEY, JSON.stringify(sanitizePadWorkspace(workspace)));
  } catch {
    // 临时浏览会话仍可正常播放。
  }
}

export function normalizePadLayoutTransition(
  workspace: PadWorkspace,
  layout: PadLayoutMode,
  stageDockCount = workspace.stageDockCount,
): PadWorkspace {
  return sanitizePadWorkspace({ ...workspace, layout, stageDockCount });
}

export function computePadEffectiveMuted(workspace: PadWorkspace, slotIndex: number): boolean {
  if (workspace.globalMuted) return true;
  if (workspace.soloSlotIndex !== null) return workspace.soloSlotIndex !== slotIndex;
  return workspace.slots[slotIndex]?.muted ?? true;
}

export function buildPadRestoreSlots(workspace: unknown, channelIds?: ReadonlySet<string>) {
  return sanitizePadWorkspace(workspace, channelIds).slots.flatMap(
    ({ playRef, preferredQualityId, preferredLineId, danmakuEnabled }, slotIndex) =>
      playRef ? [{ slotIndex, playRef, preferredQualityId, preferredLineId, danmakuEnabled }] : [],
  );
}
