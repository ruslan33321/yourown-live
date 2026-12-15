import { parseLiveInput } from './platforms';
import { getVisibleSlotCount } from './stage-layout';
import type { AppSettings, PaneSlot, PlatformId } from './types';

type PlaybackBinding = Pick<PaneSlot, 'slotIndex' | 'url' | 'platform' | 'mode'>;

export function matchesPanePlayback(current: PlaybackBinding, captured: PlaybackBinding): boolean {
  return current.slotIndex === captured.slotIndex && current.url === captured.url &&
    current.platform === captured.platform && current.mode === captured.mode;
}

export function matchesWebviewBookmarkTarget(
  guestUrl: string,
  target: { platform: PlatformId; roomId: string; url: string },
): boolean {
  const parsed = parseLiveInput(guestUrl, target.platform);
  return parsed.ok && parsed.platform === target.platform && parsed.roomId === target.roomId && parsed.url === target.url;
}

export function pickChannelOpenSlot(settings: AppSettings, activeSlotIndex: number, channelId?: string): number {
  const visibleCount = getVisibleSlotCount(settings);
  const panes = settings.panes.slice(0, visibleCount);
  const existing = channelId ? panes.find((pane) => pane.channelId === channelId && pane.url) : undefined;
  const active = panes.find((pane) => pane.slotIndex === activeSlotIndex);
  return existing?.slotIndex ?? (active && !active.url ? active.slotIndex : undefined) ??
    panes.find((pane) => !pane.url)?.slotIndex ?? (active?.slotIndex ?? 0);
}

export class PaneNavigation {
  private generations = new Map<number, number>();

  getGeneration(slotIndex: number): number {
    return this.generations.get(slotIndex) ?? 0;
  }

  invalidate(slotIndex: number): void {
    this.generations.set(slotIndex, this.getGeneration(slotIndex) + 1);
  }

  captureChannelOpening(settings: AppSettings, activeSlotIndex: number, channelId?: string) {
    const slotIndex = pickChannelOpenSlot(settings, activeSlotIndex, channelId);
    return { slotIndex, isCurrent: this.capture(slotIndex) };
  }

  capture(slotIndex: number): () => boolean {
    const generation = this.getGeneration(slotIndex);
    return () => this.getGeneration(slotIndex) === generation;
  }
}
