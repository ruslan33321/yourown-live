import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Award,
  BarChart3,
  BookmarkPlus,
  Clock,
  Download,
  Flame,
  Headphones,
  Layers,
  Play,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  TrendingDown,
  TrendingUp,
  Upload,
  X,
} from 'lucide-react';
import {
  PLATFORMS,
  PLATFORM_LIST,
  createUniqueChannelId,
  getChannelPlatformMeta,
  getFallbackGroup,
  getVisibleGroups,
  matchChannelGroup,
} from '../../shared/platforms';
import type {
  Channel,
  LiveRoomStatus,
  PlatformId,
  WatchLeaderboardSort,
  WatchStatsPeriod,
  WatchStatsStore,
} from '../../shared/types';
import {
  WATCH_STATS_BACKUP_SCHEMA,
  buildWatchStatsReport,
  createWatchReportCache,
  formatRelativeWatchTime,
  formatWatchDuration,
  validateWatchStatsBackup,
} from '../../shared/watch-stats';
import type { StreamerLeaderboardItem, WatchTrendBar } from '../../shared/watch-stats';
import { watchStatsTracker } from '../watch-stats-tracker';
import { ConfirmDialog } from './ConfirmDialog';

interface WatchStatsModalProps {
  channels: Channel[];
  customGroups: string[];
  hiddenDefaultGroups: string[];
  liveStatuses: Record<string, LiveRoomStatus>;
  onClose: () => void;
  onOpenChannel: (channel: Channel) => void;
  onOpenUnbookmarkedStreamer: (item: {
    platform: PlatformId;
    roomId: string;
    url: string;
    displayName: string;
  }) => void;
  onBookmarkStreamer: (channel: Channel) => void;
}

interface PendingImportState {
  store: WatchStatsStore;
  importedStreamers: number;
  importedDays: number;
  existingStreamers: number;
  existingTotalSec: number;
}

const PERIOD_OPTIONS: Array<{ id: WatchStatsPeriod; label: string }> = [
  { id: 'today', label: '今日' },
  { id: '7d', label: '近 7 天' },
  { id: '30d', label: '近 30 天' },
  { id: 'all', label: '全部累计' },
];

const SORT_OPTIONS: Array<{ id: WatchLeaderboardSort; label: string }> = [
  { id: 'duration', label: '按总时长' },
  { id: 'unmuted', label: '按有声主听' },
  { id: 'recent', label: '按最近观看' },
  { id: 'sessions', label: '按观看场次' },
];

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export function WatchStatsModal({
  channels,
  customGroups,
  hiddenDefaultGroups,
  liveStatuses,
  onClose,
  onOpenChannel,
  onOpenUnbookmarkedStreamer,
  onBookmarkStreamer,
}: WatchStatsModalProps) {
  const [period, setPeriod] = useState<WatchStatsPeriod>('all');
  const [sortBy, setSortBy] = useState<WatchLeaderboardSort>('duration');
  const [platformFilter, setPlatformFilter] = useState<PlatformId | 'all'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [tickVersion, setTickVersion] = useState(0);
  const [hoveredBar, setHoveredBar] = useState<WatchTrendBar | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [pendingDeleteItem, setPendingDeleteItem] = useState<StreamerLeaderboardItem | null>(null);
  const [pendingImport, setPendingImport] = useState<PendingImportState | null>(null);
  const [toastMsg, setToastMsg] = useState<{ text: string; isError?: boolean } | null>(null);

  const modalRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const reportCacheRef = useRef(createWatchReportCache());
  const toastTimerRef = useRef<number | null>(null);

  const hasSubDialog = Boolean(pendingDeleteItem || confirmClearAll || pendingImport);
  const hasSubDialogRef = useRef(hasSubDialog);
  hasSubDialogRef.current = hasSubDialog;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    return watchStatsTracker.subscribeRealtime(() => {
      setTickVersion((v) => v + 1);
    });
  }, []);

  // Initial focus, focus restoration on close, and Escape / Tab focus trap inside modal
  useEffect(() => {
    const opener =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (hasSubDialogRef.current) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (e.key === 'Tab' && modalRef.current) {
        const nodes = Array.from(
          modalRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
        ).filter((el) => el.offsetParent !== null);
        if (nodes.length === 0) return;
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || active === first || !modalRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !modalRef.current.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      if (opener && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);

  useEffect(() => {
    setHoveredBar(null);
  }, [period]);

  const showToast = useCallback((text: string, isError = false) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToastMsg({ text, isError });
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToastMsg(null);
    }, 3600);
  }, []);

  const handleCancelDelete = useCallback(() => {
    setPendingDeleteItem(null);
  }, []);

  const handleCancelClearAll = useCallback(() => {
    setConfirmClearAll(false);
  }, []);

  const handleCancelImport = useCallback(() => {
    setPendingImport(null);
  }, []);

  const readError = watchStatsTracker.getReadError();

  const activeSnap = useMemo(
    () => watchStatsTracker.getActiveSnapshot(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tickVersion]
  );

  const report = useMemo(() => {
    return buildWatchStatsReport(watchStatsTracker.getStore(), {
      period,
      channels,
      liveStatuses,
      activeStreamerKeys: activeSnap.activeStreamerKeys,
      activeSessionSecondsByKey: activeSnap.activeSessionSecondsByKey,
      sortBy,
      platformFilter,
      searchQuery,
      nowMs: Date.now(),
      historyRevision: watchStatsTracker.getHistoryRevision(),
      cache: reportCacheRef.current,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    period,
    channels,
    liveStatuses,
    activeSnap,
    sortBy,
    platformFilter,
    searchQuery,
    tickVersion,
  ]);

  const maxBarSeconds = useMemo(() => {
    return report.trendBars.reduce((m, b) => (b.seconds > m ? b.seconds : m), 0);
  }, [report.trendBars]);

  const avgBarSeconds = useMemo(() => {
    if (report.trendBars.length === 0) return 0;
    const nonZero = report.trendBars.filter((b) => b.seconds > 0);
    if (nonZero.length === 0) return 0;
    const sum = report.trendBars.reduce((acc, b) => acc + b.seconds, 0);
    return sum / report.trendBars.length;
  }, [report.trendBars]);

  const maxHourlySeconds = useMemo(() => {
    return report.hourlySeconds.reduce((m, s) => (s > m ? s : m), 0);
  }, [report.hourlySeconds]);

  const topPlatform = useMemo(() => {
    const first = report.platformBreakdown[0];
    return first && first.seconds > 0 ? first : null;
  }, [report.platformBreakdown]);

  const activeLiveItems = useMemo(() => {
    if (activeSnap.activePanes.length === 0) return [];
    const seen = new Set<string>();
    const list: Array<{
      key: string;
      platform: PlatformId;
      name: string;
      sessionSec: number;
    }> = [];
    for (const p of activeSnap.activePanes) {
      const k = `${p.platform}:${p.roomId.trim().toLowerCase()}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const matched = channels.find(
        (c) =>
          c.platform === p.platform &&
          c.roomId.trim().toLowerCase() === p.roomId.trim().toLowerCase()
      );
      list.push({
        key: k,
        platform: p.platform,
        name: matched?.name || p.displayName || `${PLATFORMS[p.platform].shortName} ${p.roomId}`,
        sessionSec: activeSnap.activeSessionSecondsByKey.get(k) ?? 0,
      });
    }
    return list;
  }, [activeSnap, channels]);

  const handleWatchItem = (item: StreamerLeaderboardItem) => {
    if (item.channelId) {
      const found = channels.find((c) => c.id === item.channelId);
      if (found) {
        onOpenChannel(found);
        onClose();
        return;
      }
    }
    onOpenUnbookmarkedStreamer({
      platform: item.platform,
      roomId: item.roomId,
      url: item.url,
      displayName: item.displayName,
    });
    onClose();
  };

  const handleQuickBookmark = (item: StreamerLeaderboardItem) => {
    const visibleGroups = getVisibleGroups(customGroups, hiddenDefaultGroups, channels);
    const selectable = visibleGroups.filter((g) => g !== '全部');
    const fallbackGroup = getFallbackGroup(selectable);
    const matchedGroup =
      matchChannelGroup(
        {
          category: item.category,
          title: item.lastTitle,
          anchorName: item.displayName,
        },
        visibleGroups
      ) || fallbackGroup;

    const existingIds = new Set(channels.map((c) => c.id));
    const newCh: Channel = {
      id: createUniqueChannelId(item.platform, item.roomId, existingIds),
      platform: item.platform,
      roomId: item.roomId,
      ...(item.hostId ? { hostId: item.hostId } : {}),
      name: item.displayName,
      group: matchedGroup,
      url: item.url,
      pinned: false,
      remarkLocked: false,
      groupLocked: false,
      createdAt: Date.now(),
    };
    onBookmarkStreamer(newCh);
    showToast(`已将「${item.displayName}」加入收藏（${matchedGroup}）`);
  };

  const handleExportStats = () => {
    watchStatsTracker.flushNow();
    const store = watchStatsTracker.getStore();
    const payload = {
      schema: WATCH_STATS_BACKUP_SCHEMA,
      exportedAt: new Date().toISOString(),
      stats: store,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dateTag = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `yourown-live-watch-stats-${dateTag}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已导出 ${Object.keys(store.streamers).length} 位主播的观看统计记录`);
  };

  const handleImportStats = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      const validated = validateWatchStatsBackup(parsed);
      if (!validated.ok) {
        showToast(validated.error, true);
        return;
      }

      const curStore = watchStatsTracker.getStore();
      const existingStreamers = Object.values(curStore.streamers).filter(
        (s) => s.totalSeconds > 0
      ).length;
      const existingTotalSec = Math.round(curStore.totals.streamSeconds);

      if (existingStreamers > 0 || existingTotalSec > 0) {
        setPendingImport({
          store: validated.store,
          importedStreamers: validated.streamerCount,
          importedDays: validated.activeDays,
          existingStreamers,
          existingTotalSec,
        });
        return;
      }

      await watchStatsTracker.importValidatedStoreAsync(validated.store);
      showToast(
        validated.streamerCount > 0
          ? `已成功导入 ${validated.streamerCount} 位主播的观看统计数据`
          : '已导入空的观看统计备份'
      );
    } catch {
      showToast('JSON 文件解析失败，请确认文件格式正确', true);
    }
  };

  const periodCompareLabel =
    period === 'today' ? '较昨日' : period === '7d' ? '较前 7 天' : period === '30d' ? '较前 30 天' : '';

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        ref={modalRef}
        className="modal-card watch-stats-modal"
        role="dialog"
        aria-modal="true"
        aria-label="观看时长统计"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ws-header">
          <div className="ws-title-group">
            <span className="ws-title-icon" aria-hidden="true">
              <BarChart3 size={17} />
            </span>
            <div>
              <div className="ws-title-row">
                <h2 className="modal-title">观看统计 · 主播陪伴报告</h2>
                <span
                  className="ws-privacy-chip"
                  title="所有观看统计 100% 存储在本地电脑，绝不上传任何服务器"
                >
                  <ShieldCheck size={11} />
                  <span>本地存储</span>
                </span>
              </div>
              <div className="ws-subtitle">
                精准记录真实在播时长 · 自动排除未开播、暂停与老板键隐藏时段
              </div>
            </div>
          </div>

          <div className="ws-header-right">
            <div className="ws-period-tabs" role="tablist" aria-label="统计周期">
              {PERIOD_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={period === opt.id}
                  className={`ws-period-btn ${period === opt.id ? 'active' : ''}`}
                  onClick={() => setPeriod(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <button
              ref={closeBtnRef}
              type="button"
              className="mini-btn ws-close-btn"
              onClick={onClose}
              title="关闭 (Esc)"
              aria-label="关闭观看统计弹窗"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {readError && (
          <div className="ws-error-banner" role="alert">
            <AlertTriangle size={14} />
            <span>
              历史统计文件读取异常（{readError}）。为保护原有历史数据，自动覆盖已暂停；待文件解除占用后将自动合并恢复。
            </span>
          </div>
        )}

        {activeLiveItems.length > 0 && (
          <div className="ws-live-banner">
            <span className="live-dot live" />
            <span className="ws-live-banner-label">
              正在观看 {activeLiveItems.length} 路直播：
            </span>
            <div className="ws-live-chips">
              {activeLiveItems.map((a) => {
                const meta = PLATFORMS[a.platform];
                return (
                  <span
                    key={a.key}
                    className="ws-live-chip"
                    style={{ color: meta.color, background: meta.bgTint }}
                  >
                    <strong>{meta.shortName}</strong>
                    <span>{a.name}</span>
                    {a.sessionSec > 0 && (
                      <em className="ws-live-chip-time">
                        {formatWatchDuration(a.sessionSec, 'compact')}
                      </em>
                    )}
                  </span>
                );
              })}
            </div>
          </div>
        )}

        <div className="ws-kpi-grid">
          <div className="ws-kpi-card">
            <div className="ws-kpi-top">
              <span className="ws-kpi-label">各路观看总时长</span>
              <Clock size={14} className="ws-kpi-icon accent" />
            </div>
            <div className="ws-kpi-value">
              {formatWatchDuration(report.streamSeconds, 'full')}
            </div>
            <div className="ws-kpi-sub">
              {report.periodDeltaPct !== null ? (
                <span
                  className={`ws-delta-pill ${
                    report.periodDeltaPct > 0
                      ? 'up'
                      : report.periodDeltaPct < 0
                        ? 'down'
                        : 'flat'
                  }`}
                >
                  {report.periodDeltaPct >= 0 ? (
                    <TrendingUp size={11} />
                  ) : (
                    <TrendingDown size={11} />
                  )}
                  <span>
                    {periodCompareLabel}{' '}
                    {report.periodDeltaPct > 0
                      ? `+${report.periodDeltaPct}%`
                      : `${report.periodDeltaPct}%`}
                  </span>
                </span>
              ) : (
                <span>
                  {period === 'today'
                    ? report.streamSeconds > 0
                      ? '今日实时累计中'
                      : '今日暂未开看'
                    : `日均 ${formatWatchDuration(report.dailyAverageSeconds, 'compact')}`}
                </span>
              )}
            </div>
          </div>

          <div className="ws-kpi-card">
            <div className="ws-kpi-top">
              <span className="ws-kpi-label">真实陪伴 & 分屏效率</span>
              <Layers size={14} className="ws-kpi-icon indigo" />
            </div>
            <div className="ws-kpi-value">
              {formatWatchDuration(report.wallClockSeconds, 'full')}
            </div>
            <div className="ws-kpi-sub">
              {report.multiScreenBonusSeconds >= 60 ? (
                <span className="ws-bonus-tag">
                  多屏多看 +{formatWatchDuration(report.multiScreenBonusSeconds, 'compact')} (
                  {report.concurrencyMultiplier.toFixed(2).replace(/\.?0+$/, '')}×)
                </span>
              ) : (
                <span>
                  有声主听 {formatWatchDuration(report.unmutedSeconds, 'compact')}
                </span>
              )}
            </div>
          </div>

          <div className="ws-kpi-card">
            <div className="ws-kpi-top">
              <span className="ws-kpi-label">看过主播 & 连续打卡</span>
              <Flame size={14} className="ws-kpi-icon flame" />
            </div>
            <div className="ws-kpi-value">
              {report.watchedStreamerCount} <small>位主播</small>
            </div>
            <div className="ws-kpi-sub">
              <span>
                连续 <strong>{report.currentStreakDays}</strong> 天 · 最长{' '}
                {report.longestStreakDays} 天 · 活跃 {report.activeDaysInPeriod} 天
              </span>
            </div>
          </div>

          <div className="ws-kpi-card">
            <div className="ws-kpi-top">
              <span className="ws-kpi-label">偏好平台 & 看播生物钟</span>
              <Sparkles size={14} className="ws-kpi-icon gold" />
            </div>
            <div className="ws-kpi-value">
              {topPlatform ? (
                <span style={{ color: topPlatform.color }}>
                  {topPlatform.shortName}{' '}
                  <small style={{ color: 'var(--text-2)' }}>{topPlatform.sharePct}%</small>
                </span>
              ) : (
                <span className="is-muted">待解锁</span>
              )}
            </div>
            <div className="ws-kpi-sub">
              <span>
                {report.persona.label} · {report.persona.windowLabel}
              </span>
            </div>
          </div>
        </div>

        <div className="ws-charts-grid">
          <div className="ws-panel-card">
            <div className="ws-panel-head">
              <div className="ws-panel-title">
                {report.trendGranularity === 'hourly'
                  ? '今日 24 小时看播分布'
                  : period === '7d'
                    ? '近 7 天每日观看趋势'
                    : period === '30d'
                      ? '近 30 天每日观看趋势'
                      : '最近 14 天观看趋势'}
              </div>
              <div className="ws-panel-readout">
                {hoveredBar ? (
                  <>
                    <strong>{hoveredBar.fullLabel}</strong>
                    <span> · {formatWatchDuration(hoveredBar.seconds, 'compact')}</span>
                    {hoveredBar.seconds > hoveredBar.wallClockSeconds &&
                      hoveredBar.wallClockSeconds > 0 && (
                        <span className="ws-readout-sub">
                          （陪伴 {formatWatchDuration(hoveredBar.wallClockSeconds, 'compact')}）
                        </span>
                      )}
                  </>
                ) : avgBarSeconds >= 60 ? (
                  <span className="ws-readout-sub">
                    {report.trendGranularity === 'hourly' ? '小时均值' : '日均'}{' '}
                    {formatWatchDuration(avgBarSeconds, 'compact')}
                  </span>
                ) : (
                  <span className="ws-readout-sub">悬停柱体查看单日详情</span>
                )}
              </div>
            </div>

            <div className="ws-trend-chart" onMouseLeave={() => setHoveredBar(null)}>
              {maxBarSeconds > 0 && avgBarSeconds > 0 && (
                <div
                  className="ws-trend-avg-line"
                  style={{
                    bottom: `${Math.min(94, Math.max(8, (avgBarSeconds / maxBarSeconds) * 100))}%`,
                  }}
                  aria-hidden="true"
                />
              )}

              <div className="ws-trend-bars">
                {report.trendBars.map((bar) => {
                  const heightPct =
                    maxBarSeconds > 0 && bar.seconds > 0
                      ? Math.max(6, Math.round((bar.seconds / maxBarSeconds) * 100))
                      : 0;
                  const platTotal = PLATFORM_LIST.reduce(
                    (acc, p) => acc + (bar.byPlatform[p.id] ?? 0),
                    0
                  );
                  const hasStacks = platTotal > 0 && report.trendGranularity === 'daily';

                  return (
                    <div
                      key={bar.key}
                      className={`ws-trend-col ${hoveredBar?.key === bar.key ? 'is-hovered' : ''} ${
                        bar.isToday ? 'is-current' : ''
                      }`}
                      onMouseEnter={() => setHoveredBar(bar)}
                    >
                      <div className="ws-trend-track">
                        {heightPct > 0 && (
                          <div className="ws-trend-fill" style={{ height: `${heightPct}%` }}>
                            {hasStacks
                              ? PLATFORM_LIST.map((p) => {
                                  const seg = bar.byPlatform[p.id] ?? 0;
                                  if (seg <= 0) return null;
                                  const segPct = (seg / platTotal) * 100;
                                  return (
                                    <span
                                      key={p.id}
                                      className="ws-trend-seg"
                                      style={{
                                        height: `${segPct}%`,
                                        background: p.color,
                                      }}
                                    />
                                  );
                                })
                              : null}
                          </div>
                        )}
                      </div>
                      <span className="ws-trend-label">{bar.label}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="ws-panel-card ws-side-panel">
            <div className="ws-side-block">
              <div className="ws-panel-head">
                <div className="ws-panel-title">各平台时长占比</div>
                <span className="ws-readout-sub">
                  {report.streamSeconds > 0
                    ? `共 ${report.watchedStreamerCount} 位主播`
                    : '暂无记录'}
                </span>
              </div>

              <div className="ws-platform-ratio-bar" aria-label="平台观看时长比例">
                {report.streamSeconds > 0 ? (
                  report.platformBreakdown.map((p) =>
                    p.seconds > 0 ? (
                      <span
                        key={p.platform}
                        className="ws-platform-ratio-seg"
                        style={{
                          width: `${p.sharePct}%`,
                          minWidth: '3px',
                          background: p.color,
                        }}
                        title={`${p.name}：${formatWatchDuration(p.seconds, 'full')} (${p.sharePct}%)`}
                      />
                    ) : null
                  )
                ) : (
                  <span className="ws-platform-ratio-empty" />
                )}
              </div>

              <div className="ws-platform-legend">
                {report.platformBreakdown.map((p) => (
                  <button
                    key={p.platform}
                    type="button"
                    className={`ws-platform-legend-item ${
                      platformFilter === p.platform ? 'active' : ''
                    }`}
                    onClick={() =>
                      setPlatformFilter((cur) => (cur === p.platform ? 'all' : p.platform))
                    }
                    title={`点击按「${p.shortName}」筛选下方主播排行榜`}
                  >
                    <span className="ws-platform-dot" style={{ background: p.color }} />
                    <span className="ws-platform-name">{p.shortName}</span>
                    <span className="ws-platform-dur">
                      {p.seconds > 0 ? formatWatchDuration(p.seconds, 'compact') : '0s'}
                    </span>
                    <span className="ws-platform-pct">{p.sharePct}%</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="ws-side-divider" />

            <div className="ws-side-block">
              <div className="ws-panel-head">
                <div className="ws-panel-title">24h 活跃生物钟</div>
                <span className="ws-persona-badge">{report.persona.label}</span>
              </div>

              <div className="ws-clock-strip" aria-label="24小时观看时段热力">
                {report.hourlySeconds.map((sec, h) => {
                  const ratio = maxHourlySeconds > 0 ? sec / maxHourlySeconds : 0;
                  const barH = sec > 0 ? Math.max(18, Math.round(ratio * 100)) : 8;
                  const isPeak = report.persona.peakHour === h && sec > 0;
                  return (
                    <div
                      key={h}
                      className={`ws-clock-col ${isPeak ? 'is-peak' : ''} ${
                        sec > 0 ? 'has-val' : ''
                      }`}
                      title={`${String(h).padStart(2, '0')}:00 – ${String(h).padStart(2, '0')}:59 · 累计陪伴 ${formatWatchDuration(sec, 'full')}`}
                    >
                      <span
                        className="ws-clock-bar"
                        style={{
                          height: `${barH}%`,
                          opacity: sec > 0 ? Math.max(0.32, ratio) : undefined,
                        }}
                      />
                    </div>
                  );
                })}
              </div>
              <div className="ws-clock-axis">
                <span>00:00</span>
                <span>06:00</span>
                <span>12:00</span>
                <span>18:00</span>
                <span>23:00</span>
              </div>
            </div>
          </div>
        </div>

        <div className="ws-leaderboard-section">
          <div className="ws-leaderboard-toolbar">
            <div className="ws-lb-title-wrap">
              <Award size={15} className="ws-lb-icon" />
              <span className="ws-lb-title">主播观看时长排行榜</span>
              <span className="ws-lb-count">{report.leaderboard.length}</span>
            </div>

            <div className="ws-lb-controls">
              <div className="ws-pf-pills">
                <button
                  type="button"
                  className={`ws-pf-pill ${platformFilter === 'all' ? 'active' : ''}`}
                  onClick={() => setPlatformFilter('all')}
                >
                  全部
                </button>
                {PLATFORM_LIST.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`ws-pf-pill ${platformFilter === p.id ? 'active' : ''}`}
                    style={
                      platformFilter === p.id
                        ? ({ '--pf-c': p.color, '--pf-bg': p.bgTint } as React.CSSProperties)
                        : undefined
                    }
                    onClick={() =>
                      setPlatformFilter((cur) => (cur === p.id ? 'all' : p.id))
                    }
                  >
                    {p.shortName}
                  </button>
                ))}
              </div>

              <div className="ws-search-box">
                <Search size={12} className="ws-search-icon" />
                <input
                  className="ws-search-input"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索主播 / 房间号 / 分区"
                  aria-label="搜索主播、房间号或分区"
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="ws-search-clear"
                    onClick={() => setSearchQuery('')}
                    aria-label="清空搜索词"
                  >
                    <X size={10} />
                  </button>
                )}
              </div>

              <select
                className="select-input ws-sort-select"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as WatchLeaderboardSort)}
                aria-label="排序方式"
              >
                {SORT_OPTIONS.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="ws-leaderboard-list">
            {report.leaderboard.length === 0 ? (
              <div className="ws-empty-state">
                <div className="ws-empty-icon">
                  <Clock size={22} />
                </div>
                <div className="ws-empty-title">
                  {searchQuery || platformFilter !== 'all'
                    ? '没有符合筛选条件的主播记录'
                    : period === 'today'
                      ? '今天还没有观看记录'
                      : '还没有主播观看时长记录'}
                </div>
                <div className="ws-empty-sub">
                  {searchQuery || platformFilter !== 'all'
                    ? '可尝试切换上方平台标签或清空搜索关键词'
                    : '打开任意直播间开始观看后，这里会自动统计每位主播的陪伴时长、主听占比与活跃时段'}
                </div>
              </div>
            ) : (
              report.leaderboard.map((item, idx) => {
                const rank = idx + 1;
                const meta = getChannelPlatformMeta(item.platform);
                return (
                  <div
                    key={item.key}
                    className={`ws-lb-row ${item.isCurrentlyWatching ? 'is-watching' : ''}`}
                  >
                    <div
                      className={`ws-rank-badge ${
                        rank === 1
                          ? 'top-1'
                          : rank === 2
                            ? 'top-2'
                            : rank === 3
                              ? 'top-3'
                              : ''
                      }`}
                    >
                      {rank}
                    </div>

                    <span
                      className={`channel-avatar ws-avatar ${
                        item.liveState === 'live' ? 'is-live' : ''
                      } ${meta.shortName.length >= 3 ? 'is-compact' : ''}`}
                      style={{ color: meta.color, background: meta.bgTint }}
                    >
                      {meta.shortName}
                    </span>

                    <div className="ws-lb-main">
                      <div className="ws-lb-top-line">
                        <div className="ws-lb-name-wrap">
                          <span className="ws-lb-name">{item.displayName}</span>
                          {item.liveState === 'live' && (
                            <span className="live-status-pill live">LIVE</span>
                          )}
                          {item.liveState === 'replay' && (
                            <span className="live-status-pill replay">轮播</span>
                          )}
                          {item.isCurrentlyWatching && (
                            <span className="playing-eq-tag ws-watching-tag">
                              <span className="eq-bars" aria-hidden="true">
                                <i />
                                <i />
                                <i />
                              </span>
                              <span>
                                观看中
                                {item.currentSessionSeconds > 0
                                  ? ` · 本场 ${formatWatchDuration(item.currentSessionSeconds, 'compact')}`
                                  : ''}
                              </span>
                            </span>
                          )}
                          {item.category && (
                            <span className="ws-category-pill">{item.category}</span>
                          )}
                          {!item.isBookmarked && (
                            <span className="ws-unbookmarked-pill">临时观看</span>
                          )}
                        </div>

                        <div className="ws-lb-duration-wrap">
                          <span className="ws-lb-duration">
                            {formatWatchDuration(item.periodSeconds, 'full')}
                          </span>
                          <span className="ws-lb-share">{item.sharePct}%</span>
                        </div>
                      </div>

                      <div className="ws-lb-bar-track">
                        <div
                          className="ws-lb-bar-fill"
                          style={{
                            width: `${Math.round(item.barRatio * 1000) / 10}%`,
                            background: meta.color,
                          }}
                        />
                      </div>

                      <div className="ws-lb-meta-line">
                        <span className="ws-meta-item" title="未静音有声收听的时长与占比">
                          <Headphones size={11} />
                          <span>
                            主听 {formatWatchDuration(item.periodUnmutedSeconds, 'compact')} (
                            {item.audioFocusPct}%)
                          </span>
                        </span>
                        <span>·</span>
                        <span>#{item.roomId}</span>
                        <span>·</span>
                        <span>
                          {item.sessionCount} 场（单场最长{' '}
                          {formatWatchDuration(item.longestSessionSeconds, 'compact')}）
                        </span>
                        <span>·</span>
                        <span>活跃 {item.activeDaysInPeriod} 天</span>
                        {period !== 'all' && item.allTimeSeconds > item.periodSeconds && (
                          <>
                            <span>·</span>
                            <span>
                              总计 {formatWatchDuration(item.allTimeSeconds, 'compact')}
                            </span>
                          </>
                        )}
                        <span className="ws-meta-last">
                          {item.isCurrentlyWatching
                            ? '当前在看'
                            : `最近 ${formatRelativeWatchTime(item.lastWatchedAt)}`}
                        </span>
                      </div>
                    </div>

                    <div className="ws-lb-actions">
                      <button
                        type="button"
                        className="ws-action-btn primary"
                        onClick={() => handleWatchItem(item)}
                        title={`立即打开「${item.displayName}」直播间`}
                      >
                        <Play size={12} />
                        <span>观看</span>
                      </button>
                      {!item.isBookmarked && (
                        <button
                          type="button"
                          className="ws-action-btn"
                          onClick={() => handleQuickBookmark(item)}
                          title="一键添加到左侧收藏主播栏"
                        >
                          <BookmarkPlus size={13} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="ws-action-btn danger"
                        onClick={() => setPendingDeleteItem(item)}
                        title={`移除「${item.displayName}」的观看统计记录`}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="ws-footer">
          <div className="ws-footer-left">
            {toastMsg ? (
              <span
                className="ws-toast-msg"
                style={toastMsg.isError ? { color: 'var(--danger)' } : undefined}
              >
                {toastMsg.text}
              </span>
            ) : (
              <span>
                累计已记录 <strong>{report.allTimeStreamerCount}</strong> 位主播 ·{' '}
                <strong>{report.allTimeActiveDays}</strong> 个看播日
              </span>
            )}
          </div>

          <div className="ws-footer-actions">
            <button
              type="button"
              className="icon-btn ws-footer-btn"
              onClick={handleExportStats}
              title="将所有观看时长统计数据导出为本地 JSON 备份"
            >
              <Download size={12} />
              <span>导出统计</span>
            </button>
            <button
              type="button"
              className="icon-btn ws-footer-btn"
              onClick={() => importInputRef.current?.click()}
              title="从导出的观看统计 JSON 文件恢复数据"
            >
              <Upload size={12} />
              <span>导入恢复</span>
            </button>
            <input
              ref={importInputRef}
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleImportStats(file);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              className="icon-btn danger ws-footer-btn"
              disabled={
                report.allTimeStreamerCount === 0 &&
                watchStatsTracker.getStore().totals.streamSeconds === 0
              }
              onClick={() => setConfirmClearAll(true)}
              title="清空全部历史观看统计数据"
            >
              <Trash2 size={12} />
              <span>清空记录</span>
            </button>
          </div>
        </div>

        {pendingDeleteItem && (
          <ConfirmDialog
            danger
            title={`移除「${pendingDeleteItem.displayName}」的统计？`}
            description={
              <>
                将清除该主播累计{' '}
                <strong>{formatWatchDuration(pendingDeleteItem.allTimeSeconds, 'full')}</strong>{' '}
                的观看记录，左侧收藏列表中的直播间本身不会被删除。
              </>
            }
            confirmText="移除统计"
            onCancel={handleCancelDelete}
            onConfirm={() => {
              const target = pendingDeleteItem;
              setPendingDeleteItem(null);
              void watchStatsTracker
                .removeStreamerAsync(target.key, target.memberKeys)
                .then(() => {
                  showToast(`已移除「${target.displayName}」的观看时长记录`);
                });
            }}
          />
        )}

        {confirmClearAll && (
          <ConfirmDialog
            danger
            title="清空全部观看统计记录？"
            description="清空后所有主播的累计观看时长、每日趋势与打卡记录将重置为零（不影响收藏的主播列表），建议清空前先导出 JSON 备份。"
            confirmText="确认清空"
            onCancel={handleCancelClearAll}
            onConfirm={() => {
              setConfirmClearAll(false);
              void watchStatsTracker.clearAllAsync().then(() => {
                showToast('已清空所有观看统计记录');
              });
            }}
          />
        )}

        {pendingImport && (
          <ConfirmDialog
            danger
            title="覆盖导入观看统计备份？"
            description={
              <>
                所选备份包含 <strong>{pendingImport.importedStreamers}</strong> 位主播（
                <strong>{pendingImport.importedDays}</strong> 个看播日），导入后将替换当前已记录的{' '}
                <strong>{pendingImport.existingStreamers}</strong> 位主播（累计{' '}
                <strong>{formatWatchDuration(pendingImport.existingTotalSec, 'full')}</strong>
                ）。
              </>
            }
            confirmText="确认覆盖导入"
            onCancel={handleCancelImport}
            onConfirm={() => {
              const next = pendingImport;
              setPendingImport(null);
              void watchStatsTracker.importValidatedStoreAsync(next.store).then(() => {
                showToast(
                  next.importedStreamers > 0
                    ? `已成功导入 ${next.importedStreamers} 位主播的观看统计数据`
                    : '已导入空的观看统计备份'
                );
              });
            }}
          />
        )}
      </div>
    </div>
  );
}
