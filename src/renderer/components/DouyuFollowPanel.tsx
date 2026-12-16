/**
 * 侧栏「斗鱼关注」视图：只读展示特别关注 / 分组 / 最近访问。
 * 点主播通过 props.onOpenStreamer 交回 App，用原生直播间方式打开（不入本地收藏）。
 */
import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import {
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

const FOLLOW_ERROR = '斗鱼关注加载失败，请稍后重试';

function failedOverview(): DouyuFollowOverview {
  return {
    ok: false,
    loggedIn: true,
    error: FOLLOW_ERROR,
    special: [],
    groups: [],
    recent: [],
    recentHasMore: false,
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
  const [groupLoading, setGroupLoading] = useState<string | null>(null);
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
  const [recentVisible, setRecentVisible] = useState(30);

  const load = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const res = await window.livehub.getDouyuFollowOverview(force);
      setOverview(res);
      setRecentPage(1);
      setRecentExtra([]);
      setRecentHasMore(res.recentHasMore);
      setRecentError(null);
      setRecentVisible(30);
    } catch {
      setOverview(failedOverview());
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (loggedIn) void load(false);
  }, [loggedIn, load]);

  const toggleGroup = useCallback(
    async (gid: string) => {
      const willExpand = !expandedGroups[gid];
      setExpandedGroups((prev) => ({ ...prev, [gid]: willExpand }));
      if (!willExpand || groupMembers[gid] || groupLoading === gid) return;
      setGroupLoading(gid);
      try {
        const res = await window.livehub.getDouyuFollowGroup(gid, 1);
        setGroupMembers((prev) => ({ ...prev, [gid]: res }));
      } catch {
        setGroupMembers((prev) => ({
          ...prev,
          [gid]: {
            ok: false,
            loggedIn: true,
            error: FOLLOW_ERROR,
            members: [],
            hasMore: false,
          },
        }));
      } finally {
        setGroupLoading((cur) => (cur === gid ? null : cur));
      }
    },
    [expandedGroups, groupMembers, groupLoading]
  );

  const loadMoreRecent = useCallback(async () => {
    const next = recentPage + 1;
    setRecentLoading(true);
    setRecentError(null);
    try {
      const res = await window.livehub.getDouyuFollowRecent(next);
      if (!res.ok) {
        setRecentError(res.error ?? FOLLOW_ERROR);
        return;
      }
      setRecentExtra((prev) => [...prev, ...res.recent]);
      setRecentPage(next);
      setRecentHasMore(res.hasMore);
    } catch {
      setRecentError(FOLLOW_ERROR);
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

  const needle = searchQuery.trim().toLowerCase();
  const okOverview = overview && overview.ok ? overview : null;
  const special = okOverview ? searchStreamers(okOverview.special, searchQuery) : [];
  const groups = okOverview
    ? okOverview.groups.filter((group) => !needle || group.name.toLowerCase().includes(needle))
    : [];
  const recentAll: DouyuFollowRecent[] = okOverview ? [...okOverview.recent, ...recentExtra] : [];
  const recent = searchStreamers(recentAll, searchQuery);
  const visibleRecent = needle ? recent : recent.slice(0, recentVisible);
  const recentRemaining = needle ? 0 : recent.length - visibleRecent.length;
  const hasAny = special.length > 0 || groups.length > 0 || recent.length > 0;

  return (
    <div className="douyu-follow-panel">
      <div className="douyu-follow-header">
        <span>斗鱼关注</span>
        {loggedIn && (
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

      {!loggedIn ? (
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
                return (
                  <div key={group.gid} className="douyu-follow-group">
                    <button
                      type="button"
                      className="douyu-follow-group-row"
                      aria-expanded={expanded}
                      onClick={() => void toggleGroup(group.gid)}
                    >
                      {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      <span className="douyu-follow-name">{group.name}</span>
                      {group.memberCount > 0 && (
                        <span className="douyu-follow-count">（{group.memberCount}）</span>
                      )}
                    </button>
                    {expanded && groupLoading === group.gid && (
                      <div className="douyu-follow-empty">加载中…</div>
                    )}
                    {expanded && memberResult && !memberResult.ok && memberResult.error && (
                      <div className="douyu-follow-error">{memberResult.error}</div>
                    )}
                    {expanded && members.map((item) => renderStreamerRow(item, `group:${group.gid}:`))}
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
                      onClick={() => setRecentVisible((n) => n + 30)}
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