export const MAX_ROOM_PLAYBACK_DELAY_SECONDS = 30;

export function isRoomPlaybackDelaySeconds(value: unknown): value is number {
  return typeof value === 'number' &&
    Number.isInteger(value) && value >= 0 && value <= MAX_ROOM_PLAYBACK_DELAY_SECONDS;
}

export function getRoomPlaybackDelaySeconds(value: unknown): number {
  return isRoomPlaybackDelaySeconds(value) ? value : 0;
}

export interface RoomPlaybackDelayUpdate {
  roomKey: string;
  seconds?: number;
  aliasKey?: string;
}

export function updateRoomPlaybackDelay(
  delays: Record<string, number> | undefined,
  { roomKey, seconds, aliasKey }: RoomPlaybackDelayUpdate
): Record<string, number> | undefined {
  let next = delays;
  if (seconds !== undefined) {
    if (!isRoomPlaybackDelaySeconds(seconds)) return delays;
    next = setRoomPlaybackDelaySeconds(delays, roomKey, seconds);
  } else if (aliasKey && aliasKey !== roomKey && !Object.hasOwn(delays ?? {}, roomKey)) {
    next = setRoomPlaybackDelaySeconds(delays, roomKey, getRoomPlaybackDelaySeconds(delays?.[aliasKey]));
  }
  return aliasKey && aliasKey !== roomKey ? setRoomPlaybackDelaySeconds(next, aliasKey, 0) : next;
}

function setRoomPlaybackDelaySeconds(
  delays: Record<string, number> | undefined,
  roomKey: string,
  value: number
): Record<string, number> | undefined {
  if (value === 0 ? !Object.hasOwn(delays ?? {}, roomKey) : delays?.[roomKey] === value) return delays;
  const next = { ...delays };
  if (value === 0) {
    delete next[roomKey];
  } else {
    next[roomKey] = value;
  }
  return next;
}

const SEEK_MARGIN_SECONDS = 0.08;
const MIN_PLAYABLE_AHEAD_SECONDS = 0.35;

export function estimateFlvDefaultBufferSeconds(
  bufferedSeconds: number,
  elapsedSeconds: number,
  delaySeconds: number
): number | null {
  if (!Number.isFinite(bufferedSeconds) || elapsedSeconds < delaySeconds) return null;
  // CDN 可能在连接时批量发送几秒的关键帧预卷。按默认播放时钟扣除已过去的时间。
  return Math.max(MIN_PLAYABLE_AHEAD_SECONDS, Math.min(24, bufferedSeconds - elapsedSeconds));
}

// 始终落在真实缓冲区间内，避免 mpegts.js 在缓冲空洞上清空 SourceBuffer。
export function getBufferedDelayTarget(ranges: TimeRanges, desiredTime: number): number | null {
  if (!Number.isFinite(desiredTime)) return null;
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const start = ranges.start(i);
    const end = ranges.end(i);
    if (desiredTime >= start && desiredTime <= end - MIN_PLAYABLE_AHEAD_SECONDS) {
      return Math.max(start + SEEK_MARGIN_SECONDS, desiredTime);
    }
  }
  return null;
}
