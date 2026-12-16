/**
 * 斗鱼关注（特别关注 / 分组 / 最近访问）响应归一化纯函数。
 *
 * 斗鱼接口的外壳不统一：data 有时是数组、有时是 JSON 字符串；字段名在页面脚本里
 * 同时出现 snake_case / camelCase 两种写法。这里都按候选键取值，坏条目跳过不抛错。
 * 渲染层与主进程共用本文件，不得引入 Electron 依赖。
 */

export const DOUYU_FOLLOW_CACHE_TTL_MS = 60_000;
export const DOUYU_FOLLOW_ERROR = '斗鱼关注加载失败，请稍后重试';

export interface DouyuFollowStreamer {
  roomId: string;
  name: string;
  roomTitle?: string;
  isLive: boolean;
  avatar?: string;
  categoryName?: string;
}

export interface DouyuFollowRecent extends DouyuFollowStreamer {
  visitedAt?: number;
}

export interface DouyuFollowGroup {
  gid: string;
  name: string;
  memberCount: number;
}

export interface DouyuFollowOverview {
  ok: boolean;
  loggedIn: boolean;
  error?: string;
  special: DouyuFollowStreamer[];
  groups: DouyuFollowGroup[];
  recent: DouyuFollowRecent[];
  recentHasMore: boolean;
}

export interface DouyuFollowGroupResult {
  ok: boolean;
  loggedIn: boolean;
  error?: string;
  members: DouyuFollowStreamer[];
  hasMore: boolean;
}

export interface DouyuFollowRecentResult {
  ok: boolean;
  loggedIn: boolean;
  error?: string;
  recent: DouyuFollowRecent[];
  hasMore: boolean;
}

export interface DouyuEnvelope {
  ok: boolean;
  notLoggedIn: boolean;
  data?: unknown;
  message?: string;
}

const ROOM_ID_KEYS = ['room_id', 'roomId', 'rid', 'roomid'];
const NAME_KEYS = ['nickname', 'name', 'showname', 'showname_zh'];
const TITLE_KEYS = ['room_name', 'roomName', 'title'];
const AVATAR_KEYS = ['avatar', 'avatar_url', 'room_src', 'roomSrc', 'owner_avatar'];
const CATEGORY_KEYS = ['cate_name', 'cateName', 'game_name', 'gameName', 'categoryName'];
const LIVE_KEYS = ['show_status', 'showStatus'];
const VISITED_AT_KEYS = ['visit_time', 'visitTime', 'visited_at', 'visitedAt', 'time'];
const GROUP_ID_KEYS = ['group_id', 'groupId', 'gid', 'id'];
const GROUP_NAME_KEYS = ['group_name', 'groupName', 'gname', 'name', 'title'];
const GROUP_COUNT_KEYS = ['count', 'member_count', 'memberCount', 'follow_count', 'room_count', 'total'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 斗鱼列表里的元素有时是 JSON 字符串（GSON.parse），这里兼容两种形态。 */
function toRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function pick(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
  }
  return undefined;
}

function pickNumber(obj: Record<string, unknown>, keys: string[]): number | undefined {
  const raw = pick(obj, keys);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) ? num : undefined;
}

function extractList(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (isRecord(data)) {
    for (const key of ['list', 'data', 'items']) {
      const value = data[key];
      if (Array.isArray(value)) return value;
    }
  }
  return [];
}

function toStreamer(rawItem: unknown): DouyuFollowStreamer | null {
  const item = toRecord(rawItem);
  if (!item) return null;
  const roomId = pick(item, ROOM_ID_KEYS);
  const name = pick(item, NAME_KEYS) ?? pick(item, TITLE_KEYS);
  if (!roomId || !name) return null;
  const streamer: DouyuFollowStreamer = {
    roomId,
    name,
    isLive: pick(item, LIVE_KEYS) === '1',
  };
  const roomTitle = pick(item, TITLE_KEYS);
  if (roomTitle) streamer.roomTitle = roomTitle;
  const avatar = pick(item, AVATAR_KEYS);
  if (avatar) streamer.avatar = avatar;
  const categoryName = pick(item, CATEGORY_KEYS);
  if (categoryName) streamer.categoryName = categoryName;
  return streamer;
}

function toStreamerList(data: unknown): DouyuFollowStreamer[] {
  const seen = new Set<string>();
  const out: DouyuFollowStreamer[] = [];
  for (const item of extractList(data)) {
    const streamer = toStreamer(item);
    if (!streamer || seen.has(streamer.roomId)) continue;
    seen.add(streamer.roomId);
    out.push(streamer);
  }
  return out;
}

function toRecentList(data: unknown): DouyuFollowRecent[] {
  const seen = new Set<string>();
  const out: DouyuFollowRecent[] = [];
  for (const rawItem of extractList(data)) {
    const streamer = toStreamer(rawItem);
    if (!streamer || seen.has(streamer.roomId)) continue;
    seen.add(streamer.roomId);
    const recent: DouyuFollowRecent = streamer;
    const item = toRecord(rawItem);
    if (item) {
      const visitedAt = pickNumber(item, VISITED_AT_KEYS);
      if (visitedAt !== undefined) {
        recent.visitedAt = visitedAt < 1e12 ? visitedAt * 1000 : visitedAt;
      }
    }
    out.push(recent);
  }
  return out;
}

function readHasMore(data: unknown): boolean | undefined {
  if (!isRecord(data)) return undefined;
  const value = data.has_more ?? data.hasMore;
  if (typeof value === 'boolean') return value;
  if (value === undefined || value === null) return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num !== 0 : undefined;
}

export function parseDouyuEnvelope(raw: unknown): DouyuEnvelope {
  if (!isRecord(raw)) return { ok: false, notLoggedIn: false };
  const message = typeof raw.msg === 'string' ? raw.msg : undefined;
  const isMinusOne = (value: unknown) => value === -1 || value === '-1';
  const notLoggedIn =
    isMinusOne(raw.error) || isMinusOne(raw.code) || /未登录|未登陆|login/i.test(message ?? '');
  if (notLoggedIn) return { ok: false, notLoggedIn: true, message };
  let data = raw.data;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return { ok: false, notLoggedIn: false, message };
    }
  }
  // error 存在时以 error 为准；没有 error 的接口（如 follow/special）用 code。
  const code = raw.error !== undefined ? raw.error : raw.code;
  const codeOk = code === undefined || code === null || code === 0 || code === '0';
  const ok = codeOk && data !== undefined;
  return { ok, notLoggedIn: false, data, message };
}

export function normalizeSpecialList(raw: unknown): DouyuFollowStreamer[] {
  const envelope = parseDouyuEnvelope(raw);
  if (!envelope.ok) return [];
  return toStreamerList(envelope.data);
}

export function normalizeGroupList(raw: unknown): DouyuFollowGroup[] {
  const envelope = parseDouyuEnvelope(raw);
  if (!envelope.ok) return [];
  const seen = new Set<string>();
  const groups: DouyuFollowGroup[] = [];
  for (const rawItem of extractList(envelope.data)) {
    const item = toRecord(rawItem);
    if (!item) continue;
    const gid = pick(item, GROUP_ID_KEYS);
    const name = pick(item, GROUP_NAME_KEYS);
    if (!gid || !name || seen.has(gid)) continue;
    seen.add(gid);
    groups.push({ gid, name, memberCount: pickNumber(item, GROUP_COUNT_KEYS) ?? 0 });
  }
  return groups;
}

export function normalizeGroupMembers(
  raw: unknown,
  limit = 120
): { members: DouyuFollowStreamer[]; hasMore: boolean } {
  const envelope = parseDouyuEnvelope(raw);
  if (!envelope.ok) return { members: [], hasMore: false };
  const rawList = extractList(envelope.data);
  const members = toStreamerList(envelope.data);
  const explicit = readHasMore(envelope.data);
  return { members, hasMore: explicit ?? rawList.length >= limit };
}

export function normalizeRecentVisits(raw: unknown): {
  recent: DouyuFollowRecent[];
  hasMore: boolean;
} {
  const envelope = parseDouyuEnvelope(raw);
  if (!envelope.ok) return { recent: [], hasMore: false };
  const recent = toRecentList(envelope.data);
  const explicit = readHasMore(envelope.data);
  let hasMore = explicit;
  if (hasMore === undefined && isRecord(envelope.data)) {
    const pageCount = Number(envelope.data.pageCount ?? envelope.data.page_count);
    const nowPage = Number(envelope.data.nowPage ?? envelope.data.now_page);
    if (Number.isFinite(pageCount) && Number.isFinite(nowPage)) {
      hasMore = nowPage < pageCount;
    } else {
      const total = Number(envelope.data.total);
      hasMore = Number.isFinite(total) && recent.length < total;
    }
  }
  return { recent, hasMore: hasMore ?? false };
}

export function searchStreamers<T extends DouyuFollowStreamer>(list: T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return list;
  return list.filter((item) =>
    [item.name, item.roomTitle, item.categoryName, item.roomId].some(
      (field) => typeof field === 'string' && field.toLowerCase().includes(needle)
    )
  );
}

export function isDouyuFollowCacheFresh(fetchedAt: number, now: number): boolean {
  return now >= fetchedAt && now - fetchedAt < DOUYU_FOLLOW_CACHE_TTL_MS;
}