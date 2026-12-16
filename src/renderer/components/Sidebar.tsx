import { useMemo, useState } from 'react';
import {
  ArrowUpDown,
  BarChart3,
  Check,
  Clock,
  Link2,
  ListOrdered,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import {
  AUTO_GROUP_VALUE,
  CHANNEL_PLATFORM_LIST,
  PLATFORM_LIST,
  createUniqueChannelId,
  findMatchingLiveChannel,
  formatWebUrlLabel,
  getChannelDedupKey,
  getChannelPlatformMeta,
  getFallbackGroup,
  getVisibleGroups,
  isLivePlatform,
  matchChannelGroup,
  parseLiveInput,
  sanitizeXiaohongshuHostId,
} from '../../shared/platforms';
import type { DouyuFollowStreamer } from '../../shared/douyu-follow';
import type {
  AuthStatusMap,
  Channel,
  ChannelPlatform,
  ChannelSortMode,
  LiveRoomStatus,
  PlatformId,
} from '../../shared/types';
import { ConfirmDialog } from './ConfirmDialog';
import { DouyuFollowPanel } from './DouyuFollowPanel';
import { formatWatchDuration } from '../../shared/watch-stats';

interface SidebarProps {
  channels: Channel[];
  customGroups: string[];
  hiddenDefaultGroups: string[];
  channelSortMode: ChannelSortMode;
  authStatus: AuthStatusMap;
  playingChannelIds: Set<string>;
  liveStatuses: Record<string, LiveRoomStatus>;
  watchSecondsLookup: Record<string, number>;
  checkingStatuses: boolean;
  onRefreshLiveStatuses: () => void;
  onAddChannel: (channel: Channel, openImmediately?: boolean) => void;
  onRemoveChannel: (id: string) => void;
  onTogglePin: (id: string) => void;
  onReorderChannels: (
    fromId: string,
    toId: string,
    position: 'before' | 'after'
  ) => void;
  onChangeChannelSortMode: (mode: ChannelSortMode) => void;
  onRenameChannel: (id: string, name: string, group?: string) => void;
  onAddGroup: (name: string) => void;
  onRemoveGroup: (name: string) => void;
  onRenameGroup: (oldName: string, newName: string) => void;
  onRestoreDefaultGroups: () => void;
  onOpenChannel: (channel: Channel) => void;
  onOpenDouyuStreamer: (item: DouyuFollowStreamer) => void;
  onLoginPlatform: (platform: PlatformId) => void;
  onOpenWatchStats: () => void;
  onOpenLoginModal: () => void;
}

const STATUS_SORT_RANK: Record<string, number> = {
  live: 0,
  replay: 1,
  unknown: 2,
  offline: 3,
};

function lookupChannelWatchSeconds(
  channel: Channel,
  watchSecondsLookup: Record<string, number>
): number {
  if (!isLivePlatform(channel.platform)) return -1;
  if (channel.platform === 'xiaohongshu') {
    const cleanHost = sanitizeXiaohongshuHostId(channel.hostId);
    if (cleanHost) {
      const byHost = watchSecondsLookup[`xiaohongshu:host:${cleanHost}`];
      if (typeof byHost === 'number') return byHost;
    }
  }
  return watchSecondsLookup[getChannelDedupKey(channel)] ?? 0;
}

export function Sidebar({
  channels,
  customGroups,
  hiddenDefaultGroups,
  channelSortMode,
  authStatus,
  playingChannelIds,
  liveStatuses,
  watchSecondsLookup,
  checkingStatuses,
  onRefreshLiveStatuses,
  onAddChannel,
  onRemoveChannel,
  onTogglePin,
  onReorderChannels,
  onChangeChannelSortMode,
  onRenameChannel,
  onAddGroup,
  onRemoveGroup,
  onRenameGroup,
  onRestoreDefaultGroups,
  onOpenChannel,
  onOpenDouyuStreamer,
  onLoginPlatform,
  onOpenWatchStats,
  onOpenLoginModal,
}: SidebarProps) {
  const [pendingDeleteGroup, setPendingDeleteGroup] = useState<string | null>(null);
  const [rawInput, setRawInput] = useState('');
  const [customName, setCustomName] = useState('');
  const [selectedPlatform, setSelectedPlatform] = useState<ChannelPlatform | 'auto'>('auto');
  const [selectedGroup, setSelectedGroup] = useState(AUTO_GROUP_VALUE);
  const [activeGroupFilter, setActiveGroupFilter] = useState('全部');
  const [sidebarMode, setSidebarMode] = useState<'local' | 'douyu'>('local');
  const [searchQuery, setSearchQuery] = useState('');
  const [pendingRoomId, setPendingRoomId] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState('');
  const [editingGroup, setEditingGroup] = useState('综合');
  const [addingGroup, setAddingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [editingGroupTab, setEditingGroupTab] = useState<string | null>(null);
  const [editingGroupTabValue, setEditingGroupTabValue] = useState('');
  const [onlyLiveFilter, setOnlyLiveFilter] = useState(false);
  const [addOptionsOpen, setAddOptionsOpen] = useState(false);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; pos: 'before' | 'after' } | null>(null);

  const liveChannelsTotal = useMemo(
    () => channels.filter((ch) => isLivePlatform(ch.platform)).length,
    [channels]
  );

  const liveCount = useMemo(
    () =>
      channels.filter((ch) => {
        if (!isLivePlatform(ch.platform)) return false;
        const st = liveStatuses[ch.id]?.status;
        return st === 'live' || st === 'replay';
      }).length,
    [channels, liveStatuses]
  );

  const groups = useMemo(
    () => getVisibleGroups(customGroups, hiddenDefaultGroups, channels),
    [channels, customGroups, hiddenDefaultGroups]
  );

  const selectableGroups = useMemo(() => groups.filter((g) => g !== '全部'), [groups]);
  const fallbackGroup = useMemo(() => getFallbackGroup(selectableGroups), [selectableGroups]);

  const filteredChannels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const indexMap = new Map<string, number>();
    channels.forEach((c, idx) => indexMap.set(c.id, idx));

    const ordered =
      channelSortMode === 'custom'
        ? [...channels]
        : channelSortMode === 'watch'
          ? [...channels].sort((a, b) => {
              if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
              const watchA = lookupChannelWatchSeconds(a, watchSecondsLookup);
              const watchB = lookupChannelWatchSeconds(b, watchSecondsLookup);
              if (watchA !== watchB) return watchB - watchA;
              const rankA =
                a.platform === 'web'
                  ? 2
                  : (STATUS_SORT_RANK[liveStatuses[a.id]?.status ?? 'unknown'] ?? 2);
              const rankB =
                b.platform === 'web'
                  ? 2
                  : (STATUS_SORT_RANK[liveStatuses[b.id]?.status ?? 'unknown'] ?? 2);
              if (rankA !== rankB) return rankA - rankB;
              return (indexMap.get(a.id) ?? 0) - (indexMap.get(b.id) ?? 0);
            })
          : [...channels].sort((a, b) => {
              if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
              const rankA =
                a.platform === 'web'
                  ? 2
                  : (STATUS_SORT_RANK[liveStatuses[a.id]?.status ?? 'unknown'] ?? 2);
              const rankB =
                b.platform === 'web'
                  ? 2
                  : (STATUS_SORT_RANK[liveStatuses[b.id]?.status ?? 'unknown'] ?? 2);
              if (rankA !== rankB) return rankA - rankB;
              return (indexMap.get(a.id) ?? 0) - (indexMap.get(b.id) ?? 0);
            });

    return ordered.filter((ch) => {
      if (activeGroupFilter !== '全部' && ch.group !== activeGroupFilter) return false;
      if (onlyLiveFilter) {
        if (ch.platform === 'web') {
          if (activeGroupFilter !== '网页') return false;
        } else {
          const st = liveStatuses[ch.id]?.status;
          if (st !== 'live' && st !== 'replay') return false;
        }
      }
      if (!q) return true;
      return (
        ch.name.toLowerCase().includes(q) ||
        ch.roomId.toLowerCase().includes(q) ||
        ch.url.toLowerCase().includes(q) ||
        getChannelPlatformMeta(ch.platform).name.includes(q) ||
        (liveStatuses[ch.id]?.title || '').toLowerCase().includes(q)
      );
    });
  }, [
    channels,
    channelSortMode,
    activeGroupFilter,
    searchQuery,
    liveStatuses,
    watchSecondsLookup,
    onlyLiveFilter,
  ]);

  const commitAdd = (
    platform: ChannelPlatform,
    roomId: string,
    url: string,
    suggestedName?: string,
    suggestedCategory?: string,
    hostId?: string
  ) => {
    const cleanHostId =
      platform === 'xiaohongshu' ? sanitizeXiaohongshuHostId(hostId) : undefined;
    const existing = findMatchingLiveChannel(channels, {
      platform,
      roomId,
      url,
      hostId: cleanHostId,
    });
    if (existing && existing.roomId === roomId && existing.url === url) {
      if (cleanHostId && !existing.hostId) {
        onAddChannel({ ...existing, hostId: cleanHostId }, true);
      } else {
        onOpenChannel(existing);
      }
      setRawInput('');
      setCustomName('');
      setPendingRoomId(null);
      setHint(`「${existing.name}」已在收藏中，已为你直接打开`);
      return;
    }

    const meta = getChannelPlatformMeta(platform);
    const displayName =
      customName.trim() ||
      suggestedName ||
      (existing && !existing.remarkLocked ? existing.name : '') ||
      (platform === 'web' ? formatWebUrlLabel(url) : `${meta.shortName} ${roomId}`);
    const isAutoGroup = selectedGroup === AUTO_GROUP_VALUE;
    const matchedGroup = isAutoGroup
      ? platform === 'web'
        ? selectableGroups.includes('网页')
          ? '网页'
          : fallbackGroup
        : matchChannelGroup(
            {
              category: suggestedCategory,
              anchorName: displayName,
              title: rawInput,
            },
            groups
          ) || fallbackGroup
      : selectedGroup || fallbackGroup;

    const existingIds = new Set(channels.map((c) => c.id));
    const newChannel: Channel = {
      id: existing?.id ?? createUniqueChannelId(platform, roomId, existingIds),
      platform,
      roomId,
      ...(cleanHostId ? { hostId: cleanHostId } : {}),
      name: displayName,
      group: matchedGroup,
      url,
      pinned: existing?.pinned ?? false,
      remarkLocked: Boolean(customName.trim()),
      groupLocked: !isAutoGroup,
      createdAt: existing?.createdAt ?? Date.now(),
    };
    onAddChannel(newChannel, true);
    setRawInput('');
    setCustomName('');
    setPendingRoomId(null);
    setHint(
      existing && existing.roomId !== roomId
        ? `已将「${existing.name}」自动续接到最新直播场次并打开`
        : null
    );
  };

  const commitNewGroup = () => {
    const name = newGroupName.trim().slice(0, 12);
    if (name && name !== '全部') {
      onAddGroup(name);
      setActiveGroupFilter(name);
    }
    setNewGroupName('');
    setAddingGroup(false);
  };

  const commitRenameGroupTab = () => {
    if (!editingGroupTab) return;
    const oldName = editingGroupTab;
    const nextName = editingGroupTabValue.trim().slice(0, 12);
    if (nextName && nextName !== '全部' && nextName !== oldName) {
      onRenameGroup(oldName, nextName);
      if (activeGroupFilter === oldName) setActiveGroupFilter(nextName);
      if (selectedGroup === oldName) setSelectedGroup(nextName);
    }
    setEditingGroupTab(null);
    setEditingGroupTabValue('');
  };

  const resolveAndCommitEnriched = async (
    raw: string,
    fallback: ChannelPlatform | undefined,
    loadingHint: string
  ) => {
    setResolving(true);
    setHint(loadingHint);
    try {
      const resolved = await window.livehub.resolveLiveInput(raw, fallback);
      if (resolved.ok && resolved.platform && resolved.roomId && resolved.url) {
        commitAdd(
          resolved.platform,
          resolved.roomId,
          resolved.url,
          resolved.suggestedName,
          resolved.suggestedCategory,
          resolved.hostId
        );
        return;
      }
      setHint(resolved.reason || '无法识别该直播间');
    } finally {
      setResolving(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (resolving) return;
    const fallback = selectedPlatform === 'auto' ? undefined : selectedPlatform;
    const syncRes = parseLiveInput(rawInput, fallback);

    if (syncRes.ok) {
      if (syncRes.platform === 'douyu' && typeof window.livehub?.resolveLiveInput === 'function') {
        await resolveAndCommitEnriched(rawInput, fallback, '正在解析斗鱼真实房间号...');
        return;
      }
      if (
        syncRes.platform === 'xiaohongshu' &&
        syncRes.roomId !== 'home' &&
        typeof window.livehub?.resolveLiveInput === 'function'
      ) {
        await resolveAndCommitEnriched(rawInput, fallback, '正在获取小红书主播信息...');
        return;
      }
      commitAdd(syncRes.platform, syncRes.roomId, syncRes.url, syncRes.suggestedName);
      return;
    }

    if (syncRes.needsShortResolve && window.livehub?.resolveLiveInput) {
      setResolving(true);
      setHint(syncRes.reason);
      try {
        const resolved = await window.livehub.resolveLiveInput(rawInput, fallback);
        if (resolved.ok && resolved.platform && resolved.roomId && resolved.url) {
          commitAdd(
            resolved.platform,
            resolved.roomId,
            resolved.url,
            resolved.suggestedName,
            resolved.suggestedCategory,
            resolved.hostId
          );
          return;
        }
        if (resolved.needsPlatform && resolved.roomId) {
          setPendingRoomId(resolved.roomId);
          setHint(resolved.reason || '请选择所属平台');
          return;
        }
        setPendingRoomId(null);
        setHint(resolved.reason || '无法识别该链接');
      } finally {
        setResolving(false);
      }
      return;
    }

    if (syncRes.needsPlatform && syncRes.roomId) {
      setPendingRoomId(syncRes.roomId);
      setHint(syncRes.reason);
      return;
    }
    setPendingRoomId(null);
    setHint(syncRes.reason);
  };

  const handlePickPlatform = (platform: PlatformId) => {
    if (!pendingRoomId) return;
    if (platform === 'douyu' && typeof window.livehub?.resolveLiveInput === 'function') {
      void resolveAndCommitEnriched(pendingRoomId, 'douyu', '正在解析斗鱼真实房间号...');
      return;
    }
    if (platform === 'xiaohongshu' && typeof window.livehub?.resolveLiveInput === 'function') {
      const check = parseLiveInput(pendingRoomId, 'xiaohongshu');
      if (!check.ok) {
        setHint(check.reason);
        return;
      }
      if (check.roomId !== 'home') {
        void resolveAndCommitEnriched(pendingRoomId, 'xiaohongshu', '正在获取小红书主播信息...');
        return;
      }
    }
    const res = parseLiveInput(pendingRoomId, platform);
    if (res.ok) {
      commitAdd(res.platform, res.roomId, res.url, res.suggestedName);
    } else {
      setHint(res.reason);
    }
  };

  const addExpanded =
    addOptionsOpen ||
    rawInput.trim().length > 0 ||
    customName.trim().length > 0 ||
    selectedPlatform !== 'auto';

  return (
    <aside className="sidebar">
      <div className="sidebar-section add-section">
        <form
          className={`add-form ${addExpanded ? 'is-expanded' : ''}`}
          onSubmit={(e) => void handleSubmit(e)}
        >
          <div className="smart-input">
            <Link2 size={14} className="smart-input-icon" aria-hidden="true" />
            <input
              className="smart-input-field"
              value={rawInput}
              onChange={(e) => {
                setRawInput(e.target.value);
                setPendingRoomId(null);
                setHint(null);
              }}
              placeholder={
                selectedPlatform === 'auto'
                  ? '粘贴直播间 / 网址 / 抖音或小红书分享'
                  : selectedPlatform === 'web'
                    ? '输入任意网址，如 douyin.com'
                    : `输入${getChannelPlatformMeta(selectedPlatform).shortName}房间号或链接`
              }
            />
            <button
              type="button"
              className={`smart-input-opt ${addExpanded ? 'active' : ''}`}
              onClick={() => setAddOptionsOpen((v) => !v)}
              title="更多选项：指定平台 / 备注名 / 分组"
              aria-expanded={addExpanded}
            >
              <SlidersHorizontal size={13} />
            </button>
            <button
              type="submit"
              className="smart-input-submit"
              disabled={resolving}
              title="添加到收藏并打开 (Enter)"
            >
              {resolving ? <RefreshCw size={14} className="spin-icon" /> : <Plus size={15} />}
            </button>
          </div>

          {addExpanded && (
            <div className="add-options">
              <div className="platform-mode-row">
                <button
                  type="button"
                  className={`platform-mode-pill ${selectedPlatform === 'auto' ? 'active' : ''}`}
                  onClick={() => setSelectedPlatform('auto')}
                  title="自动识别五平台直播间链接、短链或任意网址"
                >
                  自动
                </button>
                {CHANNEL_PLATFORM_LIST.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`platform-mode-pill ${selectedPlatform === p.id ? 'active' : ''}`}
                    style={
                      selectedPlatform === p.id
                        ? ({ '--pill-color': p.color, '--pill-bg': p.bgTint } as React.CSSProperties)
                        : undefined
                    }
                    onClick={() => setSelectedPlatform(p.id)}
                    title={
                      p.id === 'web'
                        ? '添加任意网页（抖音 / B站 / 小红书等，自动复用应用内登录 Cookie）'
                        : `指定添加 ${p.name} 房间号或链接`
                    }
                  >
                    {p.shortName}
                  </button>
                ))}
              </div>

              <div className="input-row">
                <input
                  className="text-input"
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  placeholder={selectedPlatform === 'web' ? '网站备注名（可选）' : '备注名（可选）'}
                />
                <select
                  className="select-input"
                  value={
                    selectedGroup === AUTO_GROUP_VALUE || selectableGroups.includes(selectedGroup)
                      ? selectedGroup
                      : AUTO_GROUP_VALUE
                  }
                  onChange={(e) => setSelectedGroup(e.target.value)}
                  title="选择添加后的分组（选「自动分组」将按直播分区自动匹配已有分组）"
                >
                  <option value={AUTO_GROUP_VALUE}>自动分组</option>
                  {selectableGroups.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {pendingRoomId && (
            <div className="platform-picker">
              <span className="platform-picker-label">选择平台</span>
              <div className="platform-picker-chips">
                {PLATFORM_LIST.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="platform-chip"
                    style={{ color: p.color, background: p.bgTint }}
                    onClick={() => handlePickPlatform(p.id)}
                  >
                    {p.shortName}
                  </button>
                ))}
              </div>
            </div>
          )}

          {hint && <div className="form-hint">{hint}</div>}
        </form>
      </div>

      <div className="sidebar-section filter-section">
        <div className="search-field">
          <Search size={13} className="search-field-icon" aria-hidden="true" />
          <input
            className="search-field-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索主播 / 房间号 / 标题"
          />
          {searchQuery && (
            <button
              type="button"
              className="search-field-clear"
              onClick={() => setSearchQuery('')}
              title="清除搜索"
            >
              <X size={11} />
            </button>
          )}
        </div>

        <div className="sidebar-mode-switch" role="tablist" aria-label="侧栏视图">
          <button
            type="button"
            role="tab"
            aria-selected={sidebarMode === 'local'}
            className={`sidebar-mode-btn ${sidebarMode === 'local' ? 'active' : ''}`}
            onClick={() => setSidebarMode('local')}
          >
            本地收藏
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sidebarMode === 'douyu'}
            className={`sidebar-mode-btn ${sidebarMode === 'douyu' ? 'active' : ''}`}
            onClick={() => setSidebarMode('douyu')}
          >
            斗鱼关注
          </button>
        </div>

        {sidebarMode === 'local' && (
        <div className="group-tabs">
          {groups.map((g) => {
            const canEditOrDelete = g !== '全部';
            const isRenamingThis = editingGroupTab === g;
            if (isRenamingThis) {
              return (
                <input
                  key={g}
                  className="group-add-input"
                  value={editingGroupTabValue}
                  autoFocus
                  maxLength={12}
                  placeholder="分组名..."
                  onChange={(e) => setEditingGroupTabValue(e.target.value)}
                  onBlur={commitRenameGroupTab}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      commitRenameGroupTab();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      setEditingGroupTab(null);
                      setEditingGroupTabValue('');
                    }
                  }}
                />
              );
            }
            return (
              <div
                key={g}
                className={`group-tab-wrap ${activeGroupFilter === g ? 'active' : ''}`}
              >
                <button
                  type="button"
                  className={`group-tab ${activeGroupFilter === g ? 'active' : ''} ${
                    canEditOrDelete ? 'has-close' : ''
                  }`}
                  onClick={() => setActiveGroupFilter(g)}
                  onDoubleClick={(e) => {
                    if (!canEditOrDelete) return;
                    e.stopPropagation();
                    setEditingGroupTab(g);
                    setEditingGroupTabValue(g);
                  }}
                  title={
                    canEditOrDelete
                      ? `单击筛选「${g}」，双击重命名分组，点 × 删除`
                      : '显示全部收藏主播'
                  }
                >
                  <span>{g}</span>
                  {canEditOrDelete && (
                    <span
                      className="group-tab-del"
                      role="button"
                      title={`删除分组「${g}」（该分组下主播将归入其他分组）`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setPendingDeleteGroup(g);
                      }}
                    >
                      <X size={10} />
                    </span>
                  )}
                </button>
              </div>
            );
          })}

          {addingGroup ? (
            <input
              className="group-add-input"
              value={newGroupName}
              autoFocus
              maxLength={12}
              placeholder="新分组..."
              onChange={(e) => setNewGroupName(e.target.value)}
              onBlur={commitNewGroup}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitNewGroup();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setNewGroupName('');
                  setAddingGroup(false);
                }
              }}
            />
          ) : (
            <button
              type="button"
              className="group-tab group-add-btn"
              onClick={() => setAddingGroup(true)}
              title="新建自定义分组（新添加主播支持按分区自动匹配）"
            >
              <Plus size={11} />
            </button>
          )}

          {hiddenDefaultGroups.length > 0 && (
            <button
              type="button"
              className="group-tab group-add-btn"
              onClick={onRestoreDefaultGroups}
              title={`恢复已删除的预置分组（${hiddenDefaultGroups.join('、')}）`}
            >
              <RotateCcw size={10} />
            </button>
          )}
        </div>
        )}

        {sidebarMode === 'local' && (
        <div className="live-status-bar">
          <button
            type="button"
            className={`live-filter-pill ${onlyLiveFilter ? 'active' : ''}`}
            onClick={() => setOnlyLiveFilter((v) => !v)}
            title={onlyLiveFilter ? '当前仅显示开播/轮播主播，点击查看全部' : '点击仅看当前开播主播'}
          >
            <span className={`live-dot ${liveCount > 0 ? 'live' : 'offline'}`} />
            <span>
              开播 {liveCount}/{liveChannelsTotal}
            </span>
            {onlyLiveFilter && <span className="live-filter-tag">仅开播</span>}
          </button>

          <div className="live-status-actions">
            <button
              type="button"
              className={`sort-mode-btn ${channelSortMode !== 'live' ? 'active' : ''}`}
              onClick={() =>
                onChangeChannelSortMode(
                  channelSortMode === 'live'
                    ? 'watch'
                    : channelSortMode === 'watch'
                      ? 'custom'
                      : 'live'
                )
              }
              title={
                channelSortMode === 'custom'
                  ? '当前：纯自定义顺序（无视开播状态，严格按拖拽位置固定；点击切回开播优先）'
                  : channelSortMode === 'watch'
                    ? '当前：常看优先（按累计观看时长从高到低排序；点击切纯自定义顺序）'
                    : '当前：开播优先 + 同状态内按你的自定义拖拽顺序排（点击切常看优先）'
              }
            >
              {channelSortMode === 'custom' ? (
                <ListOrdered size={13} />
              ) : channelSortMode === 'watch' ? (
                <Clock size={13} />
              ) : (
                <ArrowUpDown size={13} />
              )}
              <span>
                {channelSortMode === 'custom'
                  ? '自定义'
                  : channelSortMode === 'watch'
                    ? '常看序'
                    : '开播序'}
              </span>
            </button>

            <button
              type="button"
              className={`status-refresh-btn ${checkingStatuses ? 'spinning' : ''}`}
              onClick={onRefreshLiveStatuses}
              disabled={checkingStatuses}
              title={checkingStatuses ? '正在检测开播状态…' : '立即重新检测全部直播间开播状态'}
            >
              <RefreshCw size={13} />
            </button>
          </div>
        </div>
        )}
      </div>

      {sidebarMode === 'local' && (
      <div className="channel-list">
        {filteredChannels.length === 0 ? (
          <div className="channel-empty">
            <div className="channel-empty-icon">
              {onlyLiveFilter || searchQuery ? <Search size={18} /> : <Link2 size={18} />}
            </div>
            <div className="channel-empty-title">
              {onlyLiveFilter ? '暂无开播中的主播' : searchQuery ? '没有匹配的收藏' : '还没有收藏'}
            </div>
            <div className="channel-empty-sub">
              {onlyLiveFilter
                ? '点击上方「开播」可查看全部收藏'
                : '在上方粘贴直播间链接或任意网址（抖音 / B站等）即可加入'}
            </div>
          </div>
        ) : (
          filteredChannels.map((channel, index) => {
            const meta = getChannelPlatformMeta(channel.platform);
            const isWeb = channel.platform === 'web';
            const isPlaying = playingChannelIds.has(channel.id);
            const isEditing = editingId === channel.id;
            const liveInfo = isWeb ? undefined : liveStatuses[channel.id];
            const liveState = isWeb ? 'unknown' : (liveInfo?.status ?? 'unknown');
            const isOffline = !isWeb && liveState === 'offline';
            const watchedSeconds = !isWeb
              ? Math.max(0, lookupChannelWatchSeconds(channel, watchSecondsLookup))
              : 0;
            const watchedTipSuffix =
              watchedSeconds >= 60
                ? ` · 累计已看 ${formatWatchDuration(watchedSeconds, 'full')}`
                : '';

            const startEditing = () => {
              setEditingId(channel.id);
              setEditingValue(channel.name);
              setEditingGroup(channel.group || fallbackGroup);
            };

            const saveEditing = () => {
              const trimmed = editingValue.trim();
              if (trimmed && (trimmed !== channel.name || editingGroup !== channel.group)) {
                onRenameChannel(channel.id, trimmed, editingGroup);
              }
              setEditingId(null);
            };

            const cancelEditing = () => {
              setEditingId(null);
            };

            return (
              <div
                key={channel.id}
                className={`channel-card ${isPlaying ? 'playing' : ''} ${
                  isOffline && !isPlaying ? 'is-offline' : ''
                } ${draggingId === channel.id ? 'is-dragging' : ''} ${
                  dropTarget?.id === channel.id
                    ? dropTarget.pos === 'before'
                      ? 'drag-insert-before'
                      : 'drag-insert-after'
                    : ''
                }`}
                style={{ '--stagger': `${Math.min(index, 10) * 32}ms` } as React.CSSProperties}
                draggable={!isEditing}
                onDragStart={(e) => {
                  if (isEditing) return;
                  e.dataTransfer.setData(
                    'application/x-livehub-channel',
                    JSON.stringify(channel)
                  );
                  e.dataTransfer.setData('text/plain', channel.id);
                  e.dataTransfer.effectAllowed = 'copyMove';
                  setDraggingId(channel.id);
                }}
                onDragOver={(e) => {
                  if (!draggingId || draggingId === channel.id) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  const rect = e.currentTarget.getBoundingClientRect();
                  const pos: 'before' | 'after' =
                    e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                  setDropTarget((cur) =>
                    cur && cur.id === channel.id && cur.pos === pos
                      ? cur
                      : { id: channel.id, pos }
                  );
                }}
                onDragLeave={() => {
                  setDropTarget((cur) => (cur?.id === channel.id ? null : cur));
                }}
                onDrop={(e) => {
                  if (!draggingId || draggingId === channel.id) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const rect = e.currentTarget.getBoundingClientRect();
                  const pos: 'before' | 'after' =
                    e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                  onReorderChannels(draggingId, channel.id, pos);
                  setDraggingId(null);
                  setDropTarget(null);
                }}
                onDragEnd={() => {
                  setDraggingId(null);
                  setDropTarget(null);
                }}
                onClick={() => {
                  if (!isEditing) onOpenChannel(channel);
                }}
                title={
                  isEditing
                    ? undefined
                    : liveInfo?.title && (liveState === 'live' || liveState === 'replay')
                      ? `${channel.name} — ${liveInfo.title}${watchedTipSuffix}（点击播放，上下拖拽排序或拖到右侧分屏，双击改备注）`
                      : `点击播放，上下拖拽调整顺序或拖到右侧任意分屏，双击备注名可修改${watchedTipSuffix}`
                }
              >
                <span
                  className={`channel-avatar ${liveState === 'live' ? 'is-live' : ''} ${
                    meta.shortName.length >= 3 ? 'is-compact' : ''
                  }`}
                  style={{ color: meta.color, background: meta.bgTint }}
                >
                  {meta.shortName}
                </span>

                <div className="channel-info">
                  {isEditing ? (
                    <div className="channel-edit-row" onClick={(e) => e.stopPropagation()}>
                      <input
                        className="channel-rename-input"
                        value={editingValue}
                        autoFocus
                        placeholder="输入直播间备注"
                        onChange={(e) => setEditingValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            saveEditing();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            cancelEditing();
                          }
                        }}
                      />
                      <select
                        className="channel-group-select"
                        value={editingGroup}
                        onChange={(e) => setEditingGroup(e.target.value)}
                        title="修改所属分组"
                      >
                        {!selectableGroups.includes(editingGroup) && editingGroup && (
                          <option value={editingGroup}>{editingGroup}</option>
                        )}
                        {selectableGroups.map((g) => (
                          <option key={g} value={g}>
                            {g}
                          </option>
                        ))}
                      </select>
                      {liveInfo?.category && liveInfo.category !== editingGroup && (
                        <button
                          type="button"
                          className="channel-auto-group-chip"
                          title={`自动识别直播分区为「${liveInfo.category}」，点击一键归入此分组`}
                          onClick={() => {
                            const suggested =
                              matchChannelGroup(
                                {
                                  category: liveInfo.category,
                                  title: liveInfo.title,
                                  anchorName: liveInfo.anchorName || channel.name,
                                },
                                groups
                              ) || liveInfo.category!.slice(0, 12);
                            setEditingGroup(suggested);
                          }}
                        >
                          <Sparkles size={10} />
                          <span>{liveInfo.category.slice(0, 8)}</span>
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="channel-name-row">
                      <div
                        className="channel-name"
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          startEditing();
                        }}
                      >
                        {channel.name}
                      </div>
                      {liveState === 'live' && (
                        <span className="live-status-pill live">LIVE</span>
                      )}
                      {liveState === 'replay' && (
                        <span className="live-status-pill replay">轮播</span>
                      )}
                      {liveState === 'offline' && (
                        <span className="live-status-pill offline">未开播</span>
                      )}
                    </div>
                  )}
                  <div className="channel-sub">
                    <span className={isWeb ? 'channel-web-host' : undefined}>
                      {isWeb ? formatWebUrlLabel(channel.url) : `#${channel.roomId}`}
                    </span>
                    {!isWeb && liveInfo?.title && (liveState === 'live' || liveState === 'replay') ? (
                      <>
                        <span>·</span>
                        <span className="channel-live-title">{liveInfo.title}</span>
                      </>
                    ) : (
                      <>
                        <span>·</span>
                        <span>{channel.group}</span>
                      </>
                    )}
                    {!isWeb && watchedSeconds >= 60 && !isPlaying && (
                      <span
                        className="channel-watch-tag"
                        title={`累计已看 ${formatWatchDuration(watchedSeconds, 'full')}`}
                      >
                        <Clock size={10} />
                        <span>{formatWatchDuration(watchedSeconds, 'badge')}</span>
                      </span>
                    )}
                    {isPlaying && (
                      <span className="playing-eq-tag">
                        <span className="eq-bars" aria-hidden="true">
                          <i />
                          <i />
                          <i />
                        </span>
                        <span>{isWeb ? '浏览中' : '播放中'}</span>
                      </span>
                    )}
                  </div>
                </div>

                <div
                  className={`channel-actions ${channel.pinned || isEditing ? 'always' : ''} ${
                    isEditing ? 'editing' : ''
                  }`}
                  onClick={(e) => e.stopPropagation()}
                >
                  {isEditing ? (
                    <>
                      <button
                        className="mini-btn"
                        style={{ color: 'var(--success)' }}
                        title="保存备注 (Enter)"
                        onClick={saveEditing}
                      >
                        <Check size={12} />
                      </button>
                      <button
                        className="mini-btn"
                        title="取消 (Esc)"
                        onClick={cancelEditing}
                      >
                        <X size={12} />
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        className="mini-btn"
                        title="播放"
                        onClick={() => onOpenChannel(channel)}
                      >
                        <Play size={12} />
                      </button>
                      <button
                        className="mini-btn"
                        title="修改备注"
                        onClick={startEditing}
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        className={`mini-btn ${channel.pinned ? 'pinned' : ''}`}
                        title={channel.pinned ? '取消置顶' : '置顶收藏'}
                        onClick={() => onTogglePin(channel.id)}
                      >
                        <Star size={12} fill={channel.pinned ? 'currentColor' : 'none'} />
                      </button>
                      <button
                        className="mini-btn danger"
                        title="移除"
                        onClick={() => onRemoveChannel(channel.id)}
                      >
                        <Trash2 size={12} />
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
      )}

      {sidebarMode === 'douyu' && (
        <DouyuFollowPanel
          loggedIn={Boolean(authStatus.douyu?.loggedIn)}
          searchQuery={searchQuery}
          onLogin={() => onLoginPlatform('douyu')}
          onOpenStreamer={onOpenDouyuStreamer}
        />
      )}

      <div className="sidebar-auth-footer">
        <div className="sidebar-auth-grid">
          <div className="sidebar-auth-pills">
            {PLATFORM_LIST.map((p) => {
              const info = authStatus[p.id];
              return (
                <button
                  key={p.id}
                  className={`sidebar-auth-pill ${info?.loggedIn ? 'logged-in' : ''}`}
                  style={{ '--pf-color': p.color } as React.CSSProperties}
                  onClick={() => onLoginPlatform(p.id)}
                  title={
                    info?.loggedIn
                      ? `${p.name} 已登录（${info.accountHint || 'Cookie 已生效'}），点击可管理或切换账号`
                      : p.id === 'xiaohongshu'
                        ? `${p.name} 未登录 · 点击扫码登录同步直播广场关注与网页互动`
                        : `${p.name} 未登录 · 点击扫码登录解锁蓝光 / 原画`
                  }
                >
                  <span className={`auth-dot ${info?.loggedIn ? 'online' : ''}`} />
                  <span className="sidebar-auth-name">{p.shortName}</span>
                </button>
              );
            })}
          </div>
          <div className="sidebar-auth-actions">
            <button
              className="sidebar-auth-manage"
              onClick={onOpenWatchStats}
              title="观看时长统计 · 查看各主播累计陪伴时长与排行"
            >
              <BarChart3 size={14} />
            </button>
            <button
              className="sidebar-auth-manage"
              onClick={onOpenLoginModal}
              title="账号登录管理 · 收藏备份 · 连接诊断"
            >
              <Settings2 size={14} />
            </button>
          </div>
        </div>
      </div>

      {pendingDeleteGroup && (() => {
        const g = pendingDeleteGroup;
        const count = channels.filter((c) => c.group === g).length;
        return (
          <ConfirmDialog
            danger
            title={`删除分组「${g}」？`}
            description={
              count > 0 ? (
                <>
                  该分组下的 <strong>{count}</strong> 位主播将自动归入其他分组，主播本身不会被删除。
                </>
              ) : (
                '该分组下暂无主播，删除后不可恢复。'
              )
            }
            confirmText="删除分组"
            onCancel={() => setPendingDeleteGroup(null)}
            onConfirm={() => {
              setPendingDeleteGroup(null);
              onRemoveGroup(g);
              if (activeGroupFilter === g) setActiveGroupFilter('全部');
              if (selectedGroup === g) setSelectedGroup(AUTO_GROUP_VALUE);
            }}
          />
        );
      })()}
    </aside>
  );
}
