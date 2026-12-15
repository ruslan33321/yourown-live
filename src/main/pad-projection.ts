import { isSafeChannelId, isValidLiveRoomId, PLATFORM_LIST } from '../shared/platforms';
import type { AuthStatusMap, Channel, LiveRoomStatus, PadChannelItem, PadPlatformAuthSummary } from '../shared/types';
import { normalizeLiveTarget } from './restricted-http';

function safePadLabel(value?: string): string | undefined {
  if (!value || /:\/\/|%3a%2f%2f|xsec(?:_|%5f)token|[?&][\w.%~-]+=/i.test(value)) return;
  return value;
}

export function projectPadChannelItem(channel: Channel, status?: LiveRoomStatus): PadChannelItem | null {
  const target = normalizeLiveTarget(channel.platform, channel.roomId);
  if (!target || !isSafeChannelId(channel.id) || !isValidLiveRoomId(target.platform, channel.roomId)) return null;
  const liveTitle = safePadLabel(status?.title);
  return {
    id: channel.id,
    platform: target.platform,
    roomId: target.roomId,
    name: safePadLabel(channel.name) ?? target.roomId,
    group: safePadLabel(channel.group) ?? '综合',
    pinned: Boolean(channel.pinned),
    liveStatus: status?.status ?? 'unknown',
    ...(liveTitle ? { liveTitle } : {}),
  };
}

export function projectPadAuthSummary(auth: AuthStatusMap): PadPlatformAuthSummary {
  const project = ({ id }: (typeof PLATFORM_LIST)[number]) => {
    const value = auth[id];
    return [id, {
      loggedIn: Boolean(value?.loggedIn),
      danmakuReady: Boolean(value?.danmakuAuth?.ready),
      revision: value?.danmakuAuth?.revision ?? 0,
    }] as const;
  };
  return Object.fromEntries(PLATFORM_LIST.map(project)) as PadPlatformAuthSummary;
}
