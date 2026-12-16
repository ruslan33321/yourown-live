/**
 * 斗鱼关注主进程取数服务。
 *
 * 只打斗鱼关注页自身用到的四个只读接口（特别关注 / 分组列表 / 组内主播 / 最近访问），
 * 不拉全量关注。Cookie 由主进程从持久化会话读取后注入；HTTP 走 requestRestrictedHttp。
 * 进程内 60s 缓存，Cookie 变了自动失效。
 */
import { createHash } from 'node:crypto';
import {
  DOUYU_FOLLOW_ERROR,
  isDouyuFollowCacheFresh,
  normalizeGroupList,
  normalizeGroupMembers,
  normalizeRecentVisits,
  normalizeSpecialList,
  parseDouyuEnvelope,
  type DouyuFollowGroupResult,
  type DouyuFollowOverview,
  type DouyuFollowRecentResult,
} from '../shared/douyu-follow';

export { DOUYU_FOLLOW_ERROR };

export const DOUYU_FOLLOW_ENDPOINTS = {
  special: 'https://www.douyu.com/wgapi/livenc/liveweb/follow/special',
  groupList: 'https://www.douyu.com/wgapi/livenc/liveweb/followgroup/list',
  groupMembers: 'https://www.douyu.com/wgapi/livenc/liveweb/follow/listbygroup',
  recentVisits: 'https://www.douyu.com/wgapi/livenc/liveweb/visitedMoreList',
};

const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REFERER = 'https://www.douyu.com/directory/myFollow';
const GROUP_PAGE_SIZE = 120;
const GID_PATTERN = /^[\w-]{1,64}$/;

export interface DouyuFollowHttpRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}

export interface DouyuFollowHttpResponse {
  status: number;
  body: string;
}

export interface DouyuFollowDeps {
  /** 已登录时返回 Cookie 头；未登录返回 null。 */
  getCookieHeader: () => Promise<string | null>;
  fetchHttp: (req: DouyuFollowHttpRequest) => Promise<DouyuFollowHttpResponse>;
  now: () => number;
}

export interface DouyuFollowService {
  getOverview(force?: boolean): Promise<DouyuFollowOverview>;
  getGroupMembers(gid: string, page?: number, force?: boolean): Promise<DouyuFollowGroupResult>;
  getRecentVisits(page?: number, force?: boolean): Promise<DouyuFollowRecentResult>;
}

type EnvelopeFetch = { ok: true; raw: unknown } | { ok: false; notLoggedIn: boolean };

interface CacheEntry<T> {
  /** Cookie 的 SHA-256 指纹，只用于判断账号是否切换；不保留明文 Cookie。 */
  cookieFingerprint: string;
  fetchedAt: number;
  value: T;
}

function fingerprintCookie(cookie: string): string {
  return createHash('sha256').update(cookie).digest('hex');
}

function loggedOutOverview(): DouyuFollowOverview {
  return { ok: false, loggedIn: false, special: [], groups: [], recent: [], recentHasMore: false };
}

function buildHeaders(cookie: string, form: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    'user-agent': DESKTOP_UA,
    referer: REFERER,
    accept: 'application/json, text/plain, */*',
    cookie,
  };
  if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
  return headers;
}

function normalizePage(page: number | undefined): number {
  if (typeof page !== 'number' || !Number.isFinite(page) || page < 1) return 1;
  return Math.floor(page);
}

export function createDouyuFollowService(deps: DouyuFollowDeps): DouyuFollowService {
  let overviewCache: CacheEntry<DouyuFollowOverview> | null = null;
  const pageCache = new Map<string, CacheEntry<DouyuFollowGroupResult | DouyuFollowRecentResult>>();

  async function readCookie(): Promise<string | null> {
    try {
      return await deps.getCookieHeader();
    } catch {
      return null;
    }
  }

  function readPageCache<T extends DouyuFollowGroupResult | DouyuFollowRecentResult>(
    cacheKey: string,
    cookieFingerprint: string
  ): T | null {
    const cached = pageCache.get(cacheKey) as CacheEntry<T> | undefined;
    if (
      cached &&
      cached.cookieFingerprint === cookieFingerprint &&
      isDouyuFollowCacheFresh(cached.fetchedAt, deps.now())
    ) {
      return cached.value;
    }
    return null;
  }

  async function requestEnvelope(
    cookie: string,
    url: string,
    method: 'GET' | 'POST',
    body?: string
  ): Promise<EnvelopeFetch> {
    try {
      const res = await deps.fetchHttp({
        url,
        method,
        headers: buildHeaders(cookie, method === 'POST'),
        ...(body !== undefined ? { body } : {}),
      });
      if (res.status !== 200) return { ok: false, notLoggedIn: false };
      let parsed: unknown;
      try {
        parsed = JSON.parse(res.body);
      } catch {
        return { ok: false, notLoggedIn: false };
      }
      const envelope = parseDouyuEnvelope(parsed);
      if (!envelope.ok) return { ok: false, notLoggedIn: envelope.notLoggedIn };
      return { ok: true, raw: parsed };
    } catch {
      return { ok: false, notLoggedIn: false };
    }
  }

  async function getOverview(force = false): Promise<DouyuFollowOverview> {
    const cookie = await readCookie();
    if (!cookie) {
      overviewCache = null;
      return loggedOutOverview();
    }
    const now = deps.now();
    const cookieFingerprint = fingerprintCookie(cookie);
    if (
      !force &&
      overviewCache &&
      overviewCache.cookieFingerprint === cookieFingerprint &&
      isDouyuFollowCacheFresh(overviewCache.fetchedAt, now)
    ) {
      return overviewCache.value;
    }

    const [specialRes, groupRes, recentRes] = await Promise.all([
      requestEnvelope(cookie, DOUYU_FOLLOW_ENDPOINTS.special, 'GET'),
      requestEnvelope(cookie, DOUYU_FOLLOW_ENDPOINTS.groupList, 'POST', '{}'),
      requestEnvelope(cookie, `${DOUYU_FOLLOW_ENDPOINTS.recentVisits}?cid1=0&page=1`, 'GET'),
    ]);
    const results = [specialRes, groupRes, recentRes];
    if (results.some((r) => !r.ok && r.notLoggedIn)) {
      overviewCache = null;
      return loggedOutOverview();
    }
    if (results.some((r) => !r.ok)) {
      overviewCache = null;
      return {
        ok: false,
        loggedIn: true,
        error: DOUYU_FOLLOW_ERROR,
        special: [],
        groups: [],
        recent: [],
        recentHasMore: false,
      };
    }

    const special = normalizeSpecialList((specialRes as { raw: unknown }).raw);
    const groups = normalizeGroupList((groupRes as { raw: unknown }).raw);
    const recentResult = normalizeRecentVisits((recentRes as { raw: unknown }).raw);
    const value: DouyuFollowOverview = {
      ok: true,
      loggedIn: true,
      special,
      groups,
      recent: recentResult.recent,
      recentHasMore: recentResult.hasMore,
    };
    overviewCache = { cookieFingerprint, fetchedAt: deps.now(), value };
    return value;
  }

  async function getGroupMembers(
    gid: string,
    page = 1,
    force = false
  ): Promise<DouyuFollowGroupResult> {
    const cleanGid = String(gid ?? '');
    const pageNumber = normalizePage(page);
    if (!GID_PATTERN.test(cleanGid)) {
      return { ok: false, loggedIn: true, error: DOUYU_FOLLOW_ERROR, members: [], hasMore: false };
    }
    const cookie = await readCookie();
    if (!cookie) return { ok: false, loggedIn: false, members: [], hasMore: false };
    const cookieFingerprint = fingerprintCookie(cookie);
    const cacheKey = `group:${cleanGid}:${pageNumber}`;
    if (!force) {
      const cached = readPageCache<DouyuFollowGroupResult>(cacheKey, cookieFingerprint);
      if (cached) return cached;
    }
    const body = new URLSearchParams({
      gid: cleanGid,
      offset: String(GROUP_PAGE_SIZE * (pageNumber - 1)),
      sort: '0',
      limit: String(GROUP_PAGE_SIZE),
    }).toString();
    const res = await requestEnvelope(cookie, DOUYU_FOLLOW_ENDPOINTS.groupMembers, 'POST', body);
    if (!res.ok) {
      if (res.notLoggedIn) return { ok: false, loggedIn: false, members: [], hasMore: false };
      return { ok: false, loggedIn: true, error: DOUYU_FOLLOW_ERROR, members: [], hasMore: false };
    }
    const normalized = normalizeGroupMembers(res.raw, GROUP_PAGE_SIZE);
    const value: DouyuFollowGroupResult = {
      ok: true,
      loggedIn: true,
      members: normalized.members,
      hasMore: normalized.hasMore,
    };
    pageCache.set(cacheKey, { cookieFingerprint, fetchedAt: deps.now(), value });
    return value;
  }

  async function getRecentVisits(page = 1, force = false): Promise<DouyuFollowRecentResult> {
    const pageNumber = normalizePage(page);
    const cookie = await readCookie();
    if (!cookie) return { ok: false, loggedIn: false, recent: [], hasMore: false };
    const cookieFingerprint = fingerprintCookie(cookie);
    const cacheKey = `recent:${pageNumber}`;
    if (!force) {
      const cached = readPageCache<DouyuFollowRecentResult>(cacheKey, cookieFingerprint);
      if (cached) return cached;
    }
    const url = `${DOUYU_FOLLOW_ENDPOINTS.recentVisits}?cid1=0&page=${pageNumber}`;
    const res = await requestEnvelope(cookie, url, 'GET');
    if (!res.ok) {
      if (res.notLoggedIn) return { ok: false, loggedIn: false, recent: [], hasMore: false };
      return { ok: false, loggedIn: true, error: DOUYU_FOLLOW_ERROR, recent: [], hasMore: false };
    }
    const normalized = normalizeRecentVisits(res.raw);
    const value: DouyuFollowRecentResult = {
      ok: true,
      loggedIn: true,
      recent: normalized.recent,
      hasMore: normalized.hasMore,
    };
    pageCache.set(cacheKey, { cookieFingerprint, fetchedAt: deps.now(), value });
    return value;
  }

  return { getOverview, getGroupMembers, getRecentVisits };
}