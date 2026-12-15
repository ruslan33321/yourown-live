import type { PlatformId, SuperChatEvent, SuperChatItem, SuperChatSnapshot } from './types';

export const MAX_SUPER_CHAT_TEXT_LENGTH = 240;
export const MAX_ROOM_SUPER_CHATS = 50;
export const MAX_ROOM_SUPER_CHAT_TOMBSTONES = 120;
export const DEFAULT_SUPER_CHAT_DURATION_SEC = 60;

export interface SuperChatProjectionState {
  revokedIds: ReadonlySet<string>;
  resyncVersion: number;
}

export function updateSuperChatProjectionState(
  previous: SuperChatProjectionState,
  { deletedIds, resyncRequired }: Pick<SuperChatEvent, 'deletedIds' | 'resyncRequired'>
): SuperChatProjectionState {
  let revokedIds = previous.revokedIds;
  if (deletedIds?.length) {
    const next = new Set([...revokedIds, ...deletedIds]);
    revokedIds = next.size > 500 ? new Set([...next].slice(-250)) : next;
  }
  return { revokedIds, resyncVersion: previous.resyncVersion + (resyncRequired ? 1 : 0) };
}

export function canDisplaySuperChatProjection(
  state: SuperChatProjectionState, scId: string | undefined, projectionVersion: number
): boolean {
  return !scId || (projectionVersion === state.resyncVersion && !state.revokedIds.has(scId));
}

const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/**
 * Normalize SC body using Unicode scalar values so JS and Rust enforce the exact same 240-char cap.
 */
export function normalizeSuperChatText(raw: string, maxChars = MAX_SUPER_CHAT_TEXT_LENGTH): string {
  const collapsed = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= maxChars) return collapsed;
  return Array.from(collapsed).slice(0, maxChars).join('').trim();
}

export function normalizeSuperChatPrice(raw: unknown): number | undefined {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.round(n * 100) / 100;
}

export function formatSuperChatPriceLabel(price?: number): string {
  const safe = normalizeSuperChatPrice(price);
  if (safe === undefined) return 'SC';
  const formatted = Number.isInteger(safe) ? String(safe) : String(Number(safe.toFixed(2)));
  return `¥${formatted}`;
}

export function sanitizeHexColor(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return SAFE_HEX_COLOR_RE.test(trimmed) ? trimmed : undefined;
}

export interface SuperChatPalette {
  headerColor: string;
  bgColor: string;
  accentColor: string;
}

/**
 * Price-tier palette inspired by mainstream SC tiers, with safe fallback for unknown prices.
 */
export function resolveSuperChatPalette(
  price?: number,
  customBgColor?: string,
  customHeaderColor?: string
): SuperChatPalette {
  const safePrice = normalizeSuperChatPrice(price) ?? 0;
  let tier: SuperChatPalette;
  if (safePrice >= 1000) {
    tier = { headerColor: '#b91c1c', bgColor: '#991b1b', accentColor: '#fca5a5' };
  } else if (safePrice >= 500) {
    tier = { headerColor: '#be185d', bgColor: '#9d174d', accentColor: '#f9a8d4' };
  } else if (safePrice >= 100) {
    tier = { headerColor: '#c2410c', bgColor: '#9a3412', accentColor: '#fdba74' };
  } else if (safePrice >= 50) {
    tier = { headerColor: '#0f766e', bgColor: '#115e59', accentColor: '#5eead4' };
  } else if (safePrice >= 30) {
    tier = { headerColor: '#1d4ed8', bgColor: '#1e40af', accentColor: '#93c5fd' };
  } else if (safePrice > 0) {
    tier = { headerColor: '#0369a1', bgColor: '#075985', accentColor: '#7dd3fc' };
  } else {
    tier = { headerColor: '#b45309', bgColor: '#92400e', accentColor: '#fcd34d' };
  }

  const safeHeader = sanitizeHexColor(customHeaderColor);
  const safeBg = sanitizeHexColor(customBgColor);
  return {
    headerColor: safeHeader || tier.headerColor,
    bgColor: safeBg || tier.bgColor,
    accentColor: tier.accentColor,
  };
}

export function buildSuperChatProjectionText(item: Pick<SuperChatItem, 'priceLabel' | 'text'>): string {
  const tag = item.priceLabel && item.priceLabel !== 'SC' ? `[SC ${item.priceLabel}]` : '[SC]';
  return `${tag} ${item.text}`;
}

export function buildSyntheticSuperChatId(
  platform: PlatformId,
  user: string,
  text: string,
  tsMs: number,
  price?: number
): string {
  const secBucket = Math.floor(tsMs / 1000);
  const priceKey = price !== undefined ? String(price) : '0';
  return `${platform}:syn:${secBucket}:${priceKey}:${user.slice(0, 24)}:${text.slice(0, 32)}`;
}

export function sortSuperChatsNewestFirst(items: SuperChatItem[]): SuperChatItem[] {
  return [...items].sort((a, b) => {
    if (b.ts !== a.ts) return b.ts - a.ts;
    return b.id.localeCompare(a.id);
  });
}

export function isSuperChatActive(item: SuperChatItem, nowMs = Date.now()): boolean {
  if (typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt)) {
    return item.expiresAt > nowMs;
  }
  const duration =
    typeof item.durationSec === 'number' && item.durationSec > 0
      ? item.durationSec
      : DEFAULT_SUPER_CHAT_DURATION_SEC;
  return item.ts + duration * 1000 > nowMs;
}

export interface RendererSuperChatState {
  roomKey: string | null;
  leaseGeneration: number;
  revision: number;
  items: SuperChatItem[];
  clearedBeforeSeq: number;
  clearedIds: string[];
}

export function createEmptyRendererSuperChatState(): RendererSuperChatState {
  return {
    roomKey: null,
    leaseGeneration: 0,
    revision: 0,
    items: [],
    clearedBeforeSeq: 0,
    clearedIds: [],
  };
}

export function isSuperChatVisibleAfterClear(
  item: SuperChatItem,
  clearedBeforeSeq: number,
  clearedIds: ReadonlySet<string>
): boolean {
  if (clearedBeforeSeq <= 0 && clearedIds.size === 0) {
    return true;
  }
  if (clearedIds.has(item.id)) return false;
  if (typeof item.receivedSeq === 'number' && Number.isFinite(item.receivedSeq)) {
    return item.receivedSeq > clearedBeforeSeq;
  }
  return true;
}

export function applySuperChatSnapshot(
  prev: RendererSuperChatState,
  snapshot: SuperChatSnapshot
): RendererSuperChatState {
  // Reject any stale leaseGeneration across ALL rooms (prevents old room snapshot clobbering new room)
  if (snapshot.leaseGeneration < prev.leaseGeneration) return prev;
  const sameGeneration = snapshot.leaseGeneration === prev.leaseGeneration;
  const sameRoom = prev.roomKey === snapshot.roomKey;
  if (sameGeneration && prev.roomKey !== null) {
    if (!sameRoom) return prev;
    if (snapshot.revision < prev.revision) return prev;
  }
  const preserveClear = sameRoom && sameGeneration;
  return {
    roomKey: snapshot.roomKey,
    leaseGeneration: snapshot.leaseGeneration,
    revision: snapshot.revision,
    items: sortSuperChatsNewestFirst(snapshot.items).slice(0, MAX_ROOM_SUPER_CHATS),
    clearedBeforeSeq: preserveClear ? prev.clearedBeforeSeq : 0,
    clearedIds: preserveClear ? prev.clearedIds : [],
  };
}

export function applySuperChatEvent(
  prev: RendererSuperChatState,
  event: SuperChatEvent
): { state: RendererSuperChatState; needsResync: boolean; newlyAdded: SuperChatItem[] } {
  // Always reject events from an older leaseGeneration even if roomKey differs
  if (event.leaseGeneration < prev.leaseGeneration) {
    return { state: prev, needsResync: false, newlyAdded: [] };
  }
  const sameGeneration = event.leaseGeneration === prev.leaseGeneration;
  const sameRoom = prev.roomKey === event.roomKey;
  if (sameGeneration && prev.roomKey !== null) {
    if (!sameRoom) {
      // Same leaseGeneration can only change roomKey via canonical room upgrade (resyncRequired)
      if (!event.resyncRequired) {
        return { state: prev, needsResync: false, newlyAdded: [] };
      }
    } else if (event.revision <= prev.revision && !event.resyncRequired) {
      return { state: prev, needsResync: false, newlyAdded: [] };
    }
  }

  const preserveBase = sameRoom && sameGeneration;
  const baseItems = preserveBase ? prev.items : [];
  const clearedBeforeSeq = preserveBase ? prev.clearedBeforeSeq : 0;
  const clearedIds = preserveBase ? prev.clearedIds : [];
  const clearedSet = new Set(clearedIds);
  const byId = new Map<string, SuperChatItem>();
  for (const item of baseItems) {
    byId.set(item.id, item);
  }

  const deletedSet = new Set(event.deletedIds ?? []);
  const newlyAdded: SuperChatItem[] = [];
  if (event.upserts) {
    for (const item of event.upserts) {
      if (deletedSet.has(item.id)) continue;
      const existed = byId.has(item.id);
      byId.set(item.id, item);
      if (!existed && isSuperChatVisibleAfterClear(item, clearedBeforeSeq, clearedSet)) {
        newlyAdded.push(item);
      }
    }
  }

  for (const id of deletedSet) {
    byId.delete(id);
  }

  const nextItems = sortSuperChatsNewestFirst(Array.from(byId.values())).slice(
    0,
    MAX_ROOM_SUPER_CHATS
  );
  const gapDetected =
    Boolean(event.resyncRequired) ||
    !preserveBase ||
    (sameGeneration && event.revision > prev.revision + 1);

  return {
    state: {
      roomKey: event.roomKey,
      leaseGeneration: event.leaseGeneration,
      revision: event.revision,
      items: nextItems,
      clearedBeforeSeq,
      clearedIds,
    },
    needsResync: gapDetected,
    newlyAdded,
  };
}

export function clearRendererSuperChatCursor(
  prev: RendererSuperChatState
): RendererSuperChatState {
  const maxItemSeq = prev.items.reduce(
    (acc, item) => Math.max(acc, typeof item.receivedSeq === 'number' ? item.receivedSeq : 0),
    0
  );
  return {
    ...prev,
    clearedBeforeSeq: Math.max(prev.clearedBeforeSeq, maxItemSeq),
    clearedIds: prev.items.map((item) => item.id).slice(0, MAX_ROOM_SUPER_CHATS * 2),
  };
}

export function getVisibleRendererSuperChats(state: RendererSuperChatState): SuperChatItem[] {
  if (state.clearedBeforeSeq <= 0 && state.clearedIds.length === 0) {
    return state.items;
  }
  const hiddenSet = new Set(state.clearedIds);
  return state.items.filter((item) =>
    isSuperChatVisibleAfterClear(item, state.clearedBeforeSeq, hiddenSet)
  );
}
