import type { PadSnapshot } from '../shared/types';

export type PadPlaybackTarget = Pick<PadSnapshot, 'platform' | 'roomId' | 'playRef'>;

export function isSamePadPlaybackTarget(previous: PadPlaybackTarget, current: PadPlaybackTarget | undefined): boolean {
  if (!current || previous.platform !== current.platform || !previous.platform) return false;
  if (previous.roomId && previous.roomId === current.roomId) return true;
  const before = previous.playRef;
  const after = current.playRef;
  if (before?.kind === 'channel' && after?.kind === 'channel') return before.channelId === after.channelId;
  return before?.kind === 'room' && after?.kind === 'room' &&
    before.platform === after.platform && before.roomId === after.roomId;
}

export const PAD_PAUSE_GRACE_MS = 10_000;
export const PAD_OBSCURED_GRACE_MS = 8_000;

export function getPadSuspendDelay(now: number, pausedSince: number | null, obscuredMutedSince: number | null): number | null {
  const due = Math.min(
    pausedSince === null ? Infinity : pausedSince + PAD_PAUSE_GRACE_MS,
    obscuredMutedSince === null ? Infinity : obscuredMutedSince + PAD_OBSCURED_GRACE_MS,
  );
  return Number.isFinite(due) ? Math.max(0, due - now) : null;
}

export function isPadPlaybackSuspended(
  stream: Pick<PadSnapshot, 'playbackIntent' | 'status' | 'mediaEpoch' | 'flvProxyUrl' | 'hlsProxyUrl'> | undefined,
  pendingResumeFromEpoch: number | null,
): boolean {
  if (!stream || stream.playbackIntent === 'suspended') return true;
  if (pendingResumeFromEpoch === null) return false;
  return !(stream.mediaEpoch > pendingResumeFromEpoch && stream.status === 'live' &&
    (stream.flvProxyUrl || stream.hlsProxyUrl));
}

export function canInteractWithPad(touchLocked: boolean): boolean {
  return !touchLocked;
}

export function matchesPadLease(
  stream: Pick<PadSnapshot, 'danmakuLeaseGeneration' | 'danmakuDeliveryRoomKey'> | undefined,
  leaseGeneration: number,
  deliveryRoomKey: string,
): boolean {
  return stream?.danmakuLeaseGeneration === leaseGeneration && stream.danmakuDeliveryRoomKey === deliveryRoomKey;
}
