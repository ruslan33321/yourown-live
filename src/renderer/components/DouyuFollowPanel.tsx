/**
 * 侧栏「斗鱼关注」视图：只读展示特别关注 / 分组 / 最近访问。
 * 点主播通过 props.onOpenStreamer 交回 App，用原生直播间方式打开（不入本地收藏）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import {
  DOUYU_FOLLOW_ERROR,
  searchStreamers,
  type DouyuFollowGroupResult,
  type DouyuFollowOverview,
  type DouyuFollowRecent,
  type DouyuFollowStreamer,
} from '../../shared/douyu-follow';

interface DouyuFollowPanelProps {
  loggedIn: boolean;
  searchQuery: string;
  onLogin: () => void;
  onOpenStreamer: (item: DouyuFollowStreamer) => void;
}

const RECENT_STEP = 30;

function failedOverview(): DouyuFollowOverview {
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

function failedGroupResult(): DouyuFollowGroupResult {
  return {
    ok: false,
    loggedIn: true,
    error: DOUYU_FOLLOW_ERROR,
    members: [],
    hasMore: false,
  };
}

export function DouyuFollowPanel({
  loggedIn,
  searchQuery,
  onLogin,
  onOpenStreamer,
}: DouyuFollowPanelProps) {
  const [loading, setLoading] = useState(false);
  const [overview, setOverview] = useState<DouyuFollowOverview | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [groupMembers, setGroupMembers] = useState<Record<string, DouyuFollowGroupResult>>({});
  const [groupPage, setGroupPage] = useState<Record<string, number>>({});
  const [groupLoading, setGroupLoading] = useState<Record<string, boolean>>({});
  const [groupMoreLoading, setGroupMoreLoading] = useState<Record<string, boolean>>({});
  const [groupMoreError, setGroupMoreError] = useState<Record<string, string | undefined>>({});
  const [recentPage, setRecentPage] = useState(1);
  const [recentExtra, setRecentExtra] = useState<DouyuFollowRecent[]>([]);
  const [recentHasMore, setRecentHasMore] = useState(false);
  const [recentLoading, setRecentLoading] = useState(false);
  const [recentError, setRecentError] = useState<string | null>(null);
  const [collapsedSections, setCollapsedSections] = useState({
    special: false,
    groups: false,
    recent: false,
  });
  const [recentVisible, setRecentVisible] = useState(RECENT_STEP);
  const overviewSeqRef = useRef(0);
  const groupSeqRef = useRef(0);
  const expandedGroupsRef = useRef(expandedGroups);
  expandedGroupsRef.current = expandedGroups;

  const loadGroupMembers = useCallback(async (gid: string, page = 1, force = false) => {
    const seq = groupSeqRef.current;
    if (page === 1) {
      setGroupLoading((prev) => ({ ...prev, [gid]: true }));
    } else {
      setGroupMoreLoading((prev) => ({ ...prev, [gid]: true }));
      setGroupMoreError((prev) => ({ ...prev, [gid]: undefined }));
    }
    try {
      const res = await window.livehub.getDouyuFollowGroup(gid, page, force);
      if (seq !== groupSeqRef.current) return;
      if (page === 1) {
        const stored: DouyuFollowGroupResult = res.ok
          ? res
          : { ...res, error: res.error ?? DOUYU_FOLLOW_ERROR };
        setGroupMembers((prev) => ({ ...prev, [gid]: stored }));
        setGroupPage((prev) => ({ ...prev, [gid]: 1 }));
      } else if (res.ok) {
        setGroupMembers((prev) => {
          const cur = prev[gid];
          if (!cur || !cur.ok) return { ...prev, [gid]: res };
          const seen = new Set(cur.members.map((m) => m.roomId));
          const merged = [...cur.members];
          for (const m of res.members) {
            if (seen.has(m.roomId)) continue;
            seen.add(m.roomId);
            merged.push(m);
          }
          return { ...prev, [gid]: { ...cur, members: merged, hasMore: res.hasMore } };
        });
        setGroupPage((prev) => ({ ...prev, [gid]: page }));
      } else {
        setGroupMoreError((prev) => ({ ...prev, [gid]: res.error ?? DOUYU_FOLLOW_ERROR }));
      }
    } catch {
      if (seq !== groupSeqRef.current) return;
      if (page === 1) setGroupMembers((prev) => ({ ...prev, [gid]: failedGroupResult() }));
      else setGroupMoreError((prev) => ({ ...prev, [gid]: DOUYU_FOLLOW_ERROR }));
    } finally {
      if (seq === groupSeqRef.current) {
        if (page === 1) setGroupLoading((prev) => ({ ...prev, [gid]: false }));
        else setGroupMoreLoading((prev) => ({ ...prev, [gid]: false }));
      }
    }
  }, []);

  const load = useCallback(
    async (force = false) => {
      const seq = ++overviewSeqRef.current;
      setLoading(true);
      try {
        const res = await window.livehub.getDouyuFollowOverview(force);
        if (seq !== overviewSeqRef.current) return;
        groupSeqRef.current += 1;
        setOverview(res);
        setRecentPage(1);
        setRecentExtra([]);
        setRecentHasMore(res.recentHasMore);
        setRecentError(null);
        setRecentVisible(RECENT_STEP);
        // 保留仍然存在的已展开分组，并重新拉取它们的成员（开播状态/排序随接口更新）。
        const prevExpanded = expandedGroupsRef.current;
        const nextExpanded: Record<string, boolean> = {};
        if (res.ok) {
          for (const group of res.groups) {
            if (prevExpanded[group.gid]) nextExpanded[group.gid] = true;
          }
        }
        expandedGroupsRef.current = nextExpanded;
        setExpandedGroups(nextExpanded);
        setGroupMembers({});
        setGroupPage({});
        setGroupLoading({});
        setGroupMoreLoading({});
        setGroupMoreError({});
        for (const gid of Object.keys(nextExpanded)) {
          void loadGroupMembers(gid, 1, force);
        }
      } catch {
        if (seq !== overviewSeqRef.current) return;
        setOverview(failedOverview());
      } finally {
        if (seq === overviewSeqRef.current) setLoading(false);
      }
    },
    [loadGroupMembers]
  );

  useEffect(() => {
    if (loggedIn) void load(false);
  }, [loggedIn, load]);

  // 展开分组时强制刷新成员（绕过主进程 60s 缓存），这样开播/下播状态与接口排序是当下最新的。
  const toggleGroup = useCallback(
    (gid: string) => {
      const willExpand = !expandedGroups[gid];
      setExpandedGroups((prev) => ({ ...prev, [gid]: willExpand }));
      if (!willExpand) return;
      if (groupLoading[gid]) return;
      void loadGroupMembers(gid, 1, true);
    },
    [expandedGroups, groupLoading, loadGroupMembers]
  );

  const loadMoreRecent = useCallback(async () => {
    const next = recentPage + 1;
    setRecentLoading(true);
    setRecentError(null);
    try {
      const res = await window.livehub.getDouyuFollowRecent(next, false);
      if (!res.ok) {
        setRecentError(res.error ?? DOUYU_FOLLOW_ERROR);
        return;
      }
      setRecentExtra((prev) => [...prev, ...res.recent]);
      setRecentPage(next);
      setRecentHasMore(res.hasMore);
    } catch {
      setRecentError(DOUYU_FOLLOW_ERROR);
    } finally {
      setRecentLoading(false);
    }
  }, [recentPage]);

  const toggleSection = useCallback((key: 'special' | 'groups' | 'recent') => {
    setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const renderSectionTitle = (key: 'special' | 'groups' | 'recent', label: string) => (
    <button
      type="button"
      className="douyu-follow-section-title"
      aria-expanded={!collapsedSections[key]}
      onClick={() => toggleSection(key)}
    >
      {collapsedSections[key] ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
      <span>{label}</span>
    </button>
  );

  const renderStreamerRow = (item: DouyuFollowStreamer, keyPrefix = '') => (
    <button
      key={`${keyPrefix}${item.roomId}`}
      type="button"
      className="douyu-follow-row"
      onClick={() => onOpenStreamer(item)}
      title={item.roomTitle ?? item.name}
    >
      <span className={`live-dot ${item.isLive ? 'live' : 'offline'}`} />
      <span className="douyu-follow-name">{item.name}</span>
      {item.categoryName && <span className="douyu-follow-cat">{item.categoryName}</span>}
    </button>
  );

  const needsLogin = !loggedIn || (overview !== null && overview.loggedIn === false);
  const needle = searchQuery.trim().toLowerCase();
  const okOverview = overview && overview.ok ? overview : null;
  const special = okOverview ? searchStreamers(okOverview.special, searchQuery) : [];
  const groups = okOverview
    ? okOverview.groups.filter((group) => !needle || group.name.toLowerCase().includes(needle))
    : [];
  const recentAllRaw: DouyuFollowRecent[] = okOverview
    ? [...okOverview.recent, ...recentExtra]
    : [];
  const seenRecent = new Set<string>();
  const recentAll = recentAllRaw.filter((item) => {
    if (seenRecent.has(item.roomId)) return false;
    seenRecent.add(item.roomId);
    return true;
  });
  const recent = searchStreamers(recentAll, searchQuery);
  const visibleRecent = needle ? recent : recent.slice(0, recentVisible);
  const recentRemaining = needle ? 0 : Math.max(0, recent.length - visibleRecent.length);
  const hasAny = special.length > 0 || groups.length > 0 || recent.length > 0;

  return (
    <div className="douyu-follow-panel">
      <div className="douyu-follow-header">
        <span>斗鱼关注</span>
        {!needsLogin && (
          <button
            type="button"
            className={`status-refresh-btn ${loading ? 'spinning' : ''}`}
            disabled={loading}
            onClick={() => void load(true)}
            title="刷新斗鱼关注"
          >
            <RefreshCw size={13} />
          </button>
        )}
      </div>

      {needsLogin ? (
        <div className="douyu-follow-placeholder">
          登录斗鱼后查看关注列表
          <button type="button" className="douyu-follow-login-btn" onClick={onLogin}>
            登录斗鱼
          </button>
        </div>
      ) : overview && !overview.ok && overview.error ? (
        <div className="douyu-follow-error">
          {overview.error}
          <button type="button" onClick={() => void load(true)}>
            重试
          </button>
        </div>
      ) : !overview ? (
        <div className="douyu-follow-empty">加载中…</div>
      ) : hasAny ? (
        <>
          {special.length > 0 && (
            <div className="douyu-follow-section">
              {renderSectionTitle('special', '特别关注')}
              {!collapsedSections.special &&
                special.map((item) => renderStreamerRow(item, 'special:'))}
            </div>
          )}

          {groups.length > 0 && (
            <div className="douyu-follow-section">
              {renderSectionTitle('groups', '分组')}
              {!collapsedSections.groups &&
                groups.map((group) => {
                  const expanded = Boolean(expandedGroups[group.gid]);
                  const memberResult = groupMembers[group.gid];
                  const members = memberResult?.ok
                    ? searchStreamers(memberResult.members, searchQuery)
                    : [];
                  const loadingMore = Boolean(groupMoreLoading[group.gid]);
                  const moreError = groupMoreError[group.gid];
                  const nextPage = (groupPage[group.gid] ?? 1) + 1;
                  return (
                    <div key={group.gid} className="douyu-follow-group">
                      <button
                        type="button"
                        className="douyu-follow-group-row"
                        aria-expanded={expanded}
                        onClick={() => toggleGroup(group.gid)}
                      >
                        {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        <span className="douyu-follow-name">{group.name}</span>
                        {group.memberCount > 0 && (
                          <span className="douyu-follow-count">（{group.memberCount}）</span>
                        )}
                      </button>
                      {expanded && groupLoading[group.gid] && (
                        <div className="douyu-follow-empty">加载中…</div>
                      )}
                      {expanded && memberResult && !memberResult.ok && (
                        <div className="douyu-follow-error">
                          {memberResult.error ?? DOUYU_FOLLOW_ERROR}
                          <button
                            type="button"
                            onClick={() => void loadGroupMembers(group.gid, 1, false)}
                          >
                            重试
                          </button>
                        </div>
                      )}
                      {expanded &&
                        members.map((item) => renderStreamerRow(item, `group:${group.gid}:`))}
                      {expanded && memberResult?.ok && memberResult.hasMore && (
                        <button
                          type="button"
                          className="douyu-follow-more"
                          disabled={loadingMore}
                          onClick={() => void loadGroupMembers(group.gid, nextPage, false)}
                        >
                          {loadingMore ? '加载中…' : '加载更多'}
                        </button>
                      )}
                      {expanded && moreError && (
                        <div className="douyu-follow-error">
                          {moreError}
                          <button
                            type="button"
                            onClick={() => void loadGroupMembers(group.gid, nextPage, false)}
                          >
                            重试
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
            </div>
          )}

          {recent.length > 0 && (
            <div className="douyu-follow-section">
              {renderSectionTitle('recent', '最近访问')}
              {!collapsedSections.recent && (
                <>
                  {visibleRecent.map((item) => renderStreamerRow(item, 'recent:'))}
                  {recentRemaining > 0 && (
                    <button
                      type="button"
                      className="douyu-follow-more"
                      onClick={() => setRecentVisible((n) => n + RECENT_STEP)}
                    >
                      展开更多（还有 {recentRemaining} 条）
                    </button>
                  )}
                  {recentHasMore && (
                    <button
                      type="button"
                      className="douyu-follow-more"
                      disabled={recentLoading}
                      onClick={() => void loadMoreRecent()}
                    >
                      {recentLoading ? '加载中…' : '加载更多'}
                    </button>
                  )}
                  {recentError && <div className="douyu-follow-error">{recentError}</div>}
                </>
              )}
            </div>
          )}
        </>
      ) : needle ? (
        <div className="douyu-follow-empty">没有匹配的斗鱼关注</div>
      ) : (
        <div className="douyu-follow-empty">暂无特别关注 / 分组 / 最近访问</div>
      )}
    </div>
  );
}