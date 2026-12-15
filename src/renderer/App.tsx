import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PanelLeftClose, PanelLeftOpen, ShieldCheck, Tv } from 'lucide-react';
import { applyCastRemoteCommandToSettings, enrichLibraryChannel, mergeCastRemoteSettings, reconcileLibraryPanes } from '../shared/cast-command';
import { ensurePaneUids } from '../shared/pane-identity';
import { PaneNavigation, pickChannelOpenSlot } from '../shared/pane-navigation';
import { updateRoomPlaybackDelay, type RoomPlaybackDelayUpdate } from '../shared/room-playback-delay';
import {
  DEFAULT_BOSS_KEY_SHORTCUT,
  PLATFORM_LIST,
  SAMPLE_CHANNELS,
  findMatchingLiveChannel,
  getChannelPlatformMeta,
  getVisibleGroups,
  isLivePlatform,
  parseLiveInput,
} from '../shared/platforms';
import {
  DEFAULT_STAGE_ROW_RATIO,
  clampStageDockCount,
  getVisibleSlotCount,
  promoteStageMainInSettings,
  resizeStageDockInSettings,
  resolveStageMainSlotIndex,
  syncStageDockOrder,
} from '../shared/stage-layout';
import {
  BossVisibilityCoordinator,
  createInitialMiniWindowState,
  resolveActiveSlotAfterOverlayExit,
  resolveMiniAudioState,
  resolveMiniTargetSlot,
  type MiniAudioOverride,
} from '../shared/mini-window';
import type {
  AppSettings,
  AppUpdateCheckResult,
  AuthStatusMap,
  CastConfigPatch,
  CastRemoteControlCommand,
  CastServerStatus,
  Channel,
  ChannelLibraryOperation,
  ChannelMetaEnrichment,
  ChannelPlatform,
  ChannelQuickOption,
  ChannelSortMode,
  DanmakuArea,
  DanmakuMode,
  DirectStreamResult,
  LayoutMode,
  LibrarySyncSnapshot,
  LiveRoomStatus,
  MiniWindowState,
  PaneSlot,
  PaneViewMode,
  PersistedState,
  PlatformId,
  SplitRatios,
  ThemeMode,
} from '../shared/types';
import { applyRecordSetting, RECORD_SETTING_DEFAULTS } from '../shared/recorder-settings';
import { CastModal } from './components/CastModal';
import { ConfirmDialog } from './components/ConfirmDialog';
import type { PaneRoomBinding } from './components/LivePane';
import { LoginModal } from './components/LoginModal';
import { Sidebar } from './components/Sidebar';
import { SplitGrid } from './components/SplitGrid';
import { TopBar } from './components/TopBar';
import { UpdateModal } from './components/UpdateModal';
import { WatchStatsModal } from './components/WatchStatsModal';
import { watchStatsTracker } from './watch-stats-tracker';
import appIconUrl from './assets/app-icon.png';

const DEFAULT_AUTH_STATUS: AuthStatusMap = {
  huya: { loggedIn: false },
  douyu: { loggedIn: false },
  bilibili: { loggedIn: false },
  douyin: { loggedIn: false },
  xiaohongshu: { loggedIn: false },
};

const DEFAULT_EPOCHS: Record<PlatformId, number> = {
  huya: 0,
  douyu: 0,
  bilibili: 0,
  douyin: 0,
  xiaohongshu: 0,
};

const FALLBACK_SETTINGS: AppSettings = {
  layout: '1x2',
  sidebarCollapsed: false,
  alwaysOnTop: false,
  globalMuted: false,
  soloSlotIndex: null,
  autoHighestQuality: true,
  hideGiftEffects: true,
  volumeNormalize: false,
  danmakuEnabled: true,
  danmakuArea: 'half',
  danmakuOpacity: 0.85,
  danmakuFontSize: 18,
  danmakuSpeed: 1,
  danmakuMode: 'scroll',
  danmakuBlockKeywords: [],
  danmakuShowSuperChat: true,
  theme: 'light',
  customGroups: [],
  hiddenDefaultGroups: [],
  splitRatios: { col: 50, row: 50 },
  // Upstream default, plus our pane stable-identity wrapper.
  bossKeyShortcut: DEFAULT_BOSS_KEY_SHORTCUT,
  panes: ensurePaneUids(
    [0, 1, 2, 3].map((slotIndex) => ({
      slotIndex,
      channelId: null,
      url: null,
      platform: null,
      title: `画面 ${slotIndex + 1}`,
      muted: slotIndex !== 0,
      mode: 'pure' as const,
      volume: 1,
      fitMode: 'contain' as const,
    }))
  ),
};

const THEME_CYCLE: ThemeMode[] = ['light', 'dark', 'system'];
const isMac = window.livehub?.platform === 'darwin';

export function App() {
  const [channels, setChannels] = useState<Channel[]>(SAMPLE_CHANNELS);
  // 主屏槽位和副屏顺序一起提交，确保每次渲染都拿到完整的布局。
  const [{ settings, stageDockOrder }, setLayoutState] = useState<{
    settings: AppSettings;
    stageDockOrder: number[];
  }>({ settings: FALLBACK_SETTINGS, stageDockOrder: [] });
  const setSettings = useCallback((update: AppSettings | ((prev: AppSettings) => AppSettings)) => {
    setLayoutState((prev) => {
      const next = typeof update === 'function' ? update(prev.settings) : update;
      if (next === prev.settings) return prev;
      const visibleCount = getVisibleSlotCount(next);
      const mainSlot = resolveStageMainSlotIndex(next);
      const syncOrder = next.layout === 'stage' && (
        prev.settings.layout !== 'stage' ||
        visibleCount !== getVisibleSlotCount(prev.settings) ||
        mainSlot !== resolveStageMainSlotIndex(prev.settings)
      );
      return {
        settings: next,
        stageDockOrder: syncOrder
          ? syncStageDockOrder(prev.stageDockOrder, visibleCount, mainSlot)
          : prev.stageDockOrder,
      };
    });
  }, []);
  const [authStatus, setAuthStatus] = useState<AuthStatusMap>(DEFAULT_AUTH_STATUS);
  const [reloadEpochs, setReloadEpochs] = useState<Record<PlatformId, number>>(DEFAULT_EPOCHS);
  const [slotReloadTicks, setSlotReloadTicks] = useState<number[]>([0, 0, 0, 0]);
  const [activeSlotIndex, setActiveSlotIndex] = useState(0);
  const [maximizedSlotIndex, setMaximizedSlotIndex] = useState<number | null>(null);
  const [fullscreenSlotIndex, setFullscreenSlotIndex] = useState<number | null>(null);
  const [miniState, setMiniState] = useState<MiniWindowState>(() => createInitialMiniWindowState());
  const [miniAudioOverride, setMiniAudioOverride] = useState<MiniAudioOverride | null>(null);
  const [miniNotice, setMiniNotice] = useState<string | null>(null);
  const miniNoticeTimerRef = useRef<number | null>(null);
  const miniStateRef = useRef<MiniWindowState>(miniState);
  miniStateRef.current = miniState;
  const maximizedSlotRef = useRef<number | null>(maximizedSlotIndex);
  maximizedSlotRef.current = maximizedSlotIndex;
  const castSuspendedSlotRef = useRef<number | null>(null);
  const enterMiniModeRef = useRef<(requestedSlotIndex?: number) => Promise<void>>(async () => {});
  const exitMiniModeRef = useRef<() => Promise<void>>(async () => {});
  const miniToggleMuteRef = useRef<() => void>(() => {});
  const webviewFullscreenReqRef = useRef(0);
  const [webviewPreloadPath, setWebviewPreloadPath] = useState('');
  const [loginModalOpen, setLoginModalOpen] = useState(false);
  const [watchStatsModalOpen, setWatchStatsModalOpen] = useState(false);
  const [castModalOpen, setCastModalOpen] = useState(false);
  const [castStatus, setCastStatus] = useState<CastServerStatus | null>(null);
  const [watchSecondsLookup, setWatchSecondsLookup] = useState<Record<string, number>>({});
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<AppUpdateCheckResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const checkingUpdateRef = useRef(false);
  const [hydrated, setHydrated] = useState(false);
  const [stateWriteFailed, setStateWriteFailed] = useState(false);
  const [stateReadOnly, setStateReadOnly] = useState(false);
  const [splashStage, setSplashStage] = useState<'visible' | 'leaving' | 'gone'>('visible');
  const [liveStatuses, setLiveStatuses] = useState<Record<string, LiveRoomStatus>>({});
  const [checkingStatuses, setCheckingStatuses] = useState(false);
  const [bossHidden, setBossHidden] = useState(false);
  const bossHiddenRef = useRef(false);
  bossHiddenRef.current = bossHidden;
  const bossVisibility = useRef(new BossVisibilityCoordinator()).current;
  const lastStatusCheckAtRef = useRef(0);
  const prevAuthRef = useRef<AuthStatusMap>(DEFAULT_AUTH_STATUS);
  const authHydratedRef = useRef(false);
  const channelsRef = useRef<Channel[]>(channels);
  const settingsRef = useRef<AppSettings>(settings);
  const stateRevisionRef = useRef<number>(1);
  const adoptedLibraryRevisionRef = useRef(0);
  const adoptedStatusSeqRef = useRef(0);
  const adoptedRemoteRevisionRef = useRef(0);
  const latestLibraryRef = useRef<LibrarySyncSnapshot | null>(null);
  const pendingRemoteRef = useRef<Array<{ cmd: CastRemoteControlCommand; state: PersistedState }>>([]);
  const hydratedRef = useRef(false);
  const persistableSnapshotRef = useRef<PersistedState | null>(null);
  const paneNavigation = useRef(new PaneNavigation()).current;
  const getPaneNavigationGeneration = useCallback((slotIndex: number) => paneNavigation.getGeneration(slotIndex), [paneNavigation]);
  useLayoutEffect(() => {
    settingsRef.current = settings;
    persistableSnapshotRef.current = hydrated
      ? { channels, settings, revision: stateRevisionRef.current }
      : null;
  }, [channels, settings, hydrated]);
  const activeSlotRef = useRef(activeSlotIndex);
  activeSlotRef.current = activeSlotIndex;
  const fullscreenSlotRef = useRef(fullscreenSlotIndex);
  fullscreenSlotRef.current = fullscreenSlotIndex;
  const checkingStatusesRef = useRef(false);
  const prevChannelOptionsRef = useRef<{ sig: string; list: ReadonlyArray<ChannelQuickOption> }>({
    sig: '',
    list: [],
  });

  const showMiniNotice = useCallback((message: string) => {
    setMiniNotice(message);
    if (miniNoticeTimerRef.current !== null) {
      window.clearTimeout(miniNoticeTimerRef.current);
    }
    miniNoticeTimerRef.current = window.setTimeout(() => {
      miniNoticeTimerRef.current = null;
      setMiniNotice(null);
    }, 2400);
  }, []);

  useEffect(() => {
    return () => {
      if (miniNoticeTimerRef.current !== null) {
        window.clearTimeout(miniNoticeTimerRef.current);
      }
    };
  }, []);

  const syncActiveSlotAfterMiniExit = useCallback(() => {
    setActiveSlotIndex((cur) =>
      resolveActiveSlotAfterOverlayExit(
        cur,
        maximizedSlotRef.current,
        getVisibleSlotCount(settingsRef.current)
      )
    );
  }, []);

  useEffect(() => {
    if (typeof window.livehub?.getMiniModeState === 'function') {
      void window.livehub
        .getMiniModeState()
        .then((st) => {
          setMiniState(st);
          if (!st.active && st.phase === 'normal') {
            setMiniAudioOverride(null);
          }
        })
        .catch(() => {});
    }
    if (typeof window.livehub?.onMiniModeChanged !== 'function') return;
    return window.livehub.onMiniModeChanged((next) => {
      const wasMini = miniStateRef.current.active || miniStateRef.current.phase !== 'normal';
      setMiniState(next);
      if (next.phase === 'normal' && !next.active) {
        setMiniAudioOverride(null);
        if (wasMini) {
          syncActiveSlotAfterMiniExit();
        }
      }
      if (next.error) {
        showMiniNotice(next.error);
      }
    });
  }, [showMiniNotice, syncActiveSlotAfterMiniExit]);

  // Preserve exact array reference unless a channel's id/platform/name actually changed,
  // so 60s status/group refreshes, pin toggles, or drags never pierce React.memo(LivePane)!
  const channelOptions = useMemo<ReadonlyArray<ChannelQuickOption>>(() => {
    const sig = channels
      .map((c) => `${c.id}\t${c.platform}\t${c.name}\t${c.roomId}\t${c.hostId || ''}`)
      .join('\n');
    if (sig === prevChannelOptionsRef.current.sig) {
      return prevChannelOptionsRef.current.list;
    }
    const list: ChannelQuickOption[] = channels.map((c) => ({
      id: c.id,
      platform: c.platform,
      name: c.name,
      roomId: c.roomId,
      ...(c.hostId ? { hostId: c.hostId } : {}),
    }));
    prevChannelOptionsRef.current = { sig, list };
    return list;
  }, [channels]);

  const applyAuthStatusUpdate = useCallback(
    (nextStatus: AuthStatusMap, changedPlatform?: PlatformId) => {
      const prev = prevAuthRef.current;
      for (const platform of ['douyu', 'bilibili'] as const) {
        const current = prev[platform].danmakuAuth;
        if (current && current.revision > (nextStatus[platform].danmakuAuth?.revision ?? -1)) {
          nextStatus = { ...nextStatus, [platform]: prev[platform] };
        }
      }
      const platformsToReload: PlatformId[] = [];
      if (authHydratedRef.current) {
        PLATFORM_LIST.forEach(({ id: pid }) => {
          if (!prev[pid]?.loggedIn && nextStatus[pid]?.loggedIn) {
            platformsToReload.push(pid);
          } else if (changedPlatform === pid && nextStatus[pid]?.loggedIn && !prev[pid]?.loggedIn) {
            platformsToReload.push(pid);
          }
        });
      }
      prevAuthRef.current = nextStatus;
      setAuthStatus(nextStatus);

      if (platformsToReload.length > 0) {
        // Clear any previously pinned low quality on newly authenticated platforms so
        // autoHighestQuality immediately upgrades Bilibili/etc. from 720P to 1080P 原画.
        setSettings((prev) => {
          if (!prev.autoHighestQuality) return prev;
          let changed = false;
          const nextPanes = prev.panes.map((p) => {
            if (isLivePlatform(p.platform) && platformsToReload.includes(p.platform) && p.preferredQualityId) {
              changed = true;
              return { ...p, preferredQualityId: undefined };
            }
            return p;
          });
          return changed ? { ...prev, panes: nextPanes } : prev;
        });
        setReloadEpochs((epochs) => {
          const updated = { ...epochs };
          platformsToReload.forEach((pid) => {
            updated[pid] = (updated[pid] || 0) + 1;
          });
          return updated;
        });
      }
    },
    []
  );

  const adoptLibrarySnapshot = useCallback((snapshot: LibrarySyncSnapshot) => {
    if (snapshot.libraryRevision <= adoptedLibraryRevisionRef.current) return;
    const previousChannels = channelsRef.current;
    adoptedLibraryRevisionRef.current = snapshot.libraryRevision;
    latestLibraryRef.current = snapshot;
    channelsRef.current = snapshot.channels;
    stateRevisionRef.current = Math.max(stateRevisionRef.current, snapshot.revision);
    setChannels(snapshot.channels);
    if (!hydratedRef.current) return;
    const before = new Map(previousChannels.map((channel) => [channel.id, channel]));
    const current = new Map(snapshot.channels.map((channel) => [channel.id, channel]));
    setLiveStatuses((prev) => {
      const statuses = Object.entries(prev);
      const matching = statuses.filter(([id]) => {
        const old = before.get(id);
        const channel = current.get(id);
        return old && channel && old.url === channel.url &&
          old.platform === channel.platform && old.roomId === channel.roomId;
      });
      return matching.length === statuses.length ? prev : Object.fromEntries(matching);
    });
    setSettings((prev) => ({
      ...prev,
      customGroups: snapshot.customGroups,
      hiddenDefaultGroups: snapshot.hiddenDefaultGroups,
      panes: reconcileLibraryPanes(
        prev.panes, previousChannels, snapshot.channels,
        snapshot.renamedChannelId ? new Set([snapshot.renamedChannelId]) : undefined
      ),
    }));
  }, [setSettings]);

  const applyLibraryOperation = useCallback(async (op: ChannelLibraryOperation) => {
    const background = op.type === 'enrich-channel-meta' || op.type === 'enrich-channels-meta-batch';
    const result = await window.livehub.applyLibraryOperation(
      background ? op : { ...op, opId: op.opId ?? crypto.randomUUID() }
    );
    adoptLibrarySnapshot(result.snapshot);
    return result;
  }, [adoptLibrarySnapshot]);

  // Sync light/dark/system theme with DOM attribute and Windows titlebar overlay
  useEffect(() => {
    const mode: ThemeMode = settings.theme ?? 'light';
    const media = window.matchMedia('(prefers-color-scheme: dark)');

    const applyTheme = () => {
      const isDark = mode === 'dark' || (mode === 'system' && media.matches);
      document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
      if (typeof window.livehub?.setWindowTheme === 'function') {
        void window.livehub.setWindowTheme(isDark);
      }
    };

    applyTheme();
    if (mode === 'system') {
      media.addEventListener('change', applyTheme);
      return () => media.removeEventListener('change', applyTheme);
    }
  }, [settings.theme]);

  useEffect(() => {
    let mounted = true;
    void watchStatsTracker.hydrate();
    const unlistenWatchSummary = watchStatsTracker.subscribeSummary((lookup) => {
      if (mounted) {
        setWatchSecondsLookup(lookup);
      }
    });

    const unlistenPersistence = window.livehub.onStatePersistenceStatus(setStateWriteFailed);
    const unlistenRecovery = window.livehub.onStateReadOnlyRecovery((readOnly) => {
      if (readOnly) setStateReadOnly(true);
    });
    const unlistenLibrary = window.livehub.onLibrarySync(adoptLibrarySnapshot);
    const unlistenLiveStatuses = window.livehub.onLiveStatusesSync((packet) => {
      if (packet.statusSeq <= adoptedStatusSeqRef.current) return;
      adoptedStatusSeqRef.current = packet.statusSeq;
      setLiveStatuses(packet.statuses);
    });

    const loadStateWhenReadable = async () => {
      while (mounted) {
        const state = await window.livehub.loadState();
        if (state) return state;
        await new Promise<void>((resolve) => window.setTimeout(resolve, 1200));
      }
      return null;
    };

    const visibilityToken = bossVisibility.captureSnapshotToken();
    Promise.all([
      loadStateWhenReadable(),
      window.livehub.getWebviewPreloadPath(),
      window.livehub.getAuthStatus(),
      typeof window.livehub.getWindowVisibility === 'function'
        ? window.livehub.getWindowVisibility().catch(() => null)
        : Promise.resolve(null),
    ]).then(([state, preloadPath, initialAuth, initialVisibility]) => {
      if (!mounted || !state) return;
      if (initialVisibility && bossVisibility.applyInitialSnapshot(visibilityToken, initialVisibility.bossHidden)) {
        watchStatsTracker.setWindowVisibility(initialVisibility);
        setBossHidden(bossVisibility.getBossHidden());
      }
      const revision = state.revision ?? 1;
      stateRevisionRef.current = Math.max(stateRevisionRef.current, revision);
      adoptLibrarySnapshot({
        channels: state.channels,
        customGroups: state.settings.customGroups ?? [],
        hiddenDefaultGroups: state.settings.hiddenDefaultGroups ?? [],
        libraryRevision: state.libraryRevision ?? 1,
        revision,
      });
      let initialSettings = state.settings;
      for (const remote of pendingRemoteRef.current) {
        if ((remote.state.revision ?? 0) > revision) {
          initialSettings = mergeCastRemoteSettings(initialSettings, remote.state.settings, remote.cmd);
        }
      }
      pendingRemoteRef.current = [];
      adoptedRemoteRevisionRef.current = Math.max(adoptedRemoteRevisionRef.current, revision);
      const library = latestLibraryRef.current!;
      setSettings({
        ...initialSettings,
        customGroups: library.customGroups,
        hiddenDefaultGroups: library.hiddenDefaultGroups,
        panes: reconcileLibraryPanes(
          initialSettings.panes, state.channels, library.channels,
          library.renamedChannelId ? new Set([library.renamedChannelId]) : undefined
        ),
      });
      hydratedRef.current = true;
      if (state.settings.layout === 'stage') {
        setActiveSlotIndex(resolveStageMainSlotIndex(state.settings));
      }
      setWebviewPreloadPath(preloadPath);
      applyAuthStatusUpdate(initialAuth);
      authHydratedRef.current = true;
      setHydrated(true);
      if (state.settings.alwaysOnTop) {
        void window.livehub.setAlwaysOnTop(true);
      }
    });

    const unlistenBoss = window.livehub.onBossKeyTriggered((hidden) => {
      watchStatsTracker.setBossHidden(hidden);
      setBossHidden(bossVisibility.applyLiveEvent(hidden));
    });

    const unlistenWindowVisibility =
      typeof window.livehub.onWindowVisibilityChanged === 'function'
        ? window.livehub.onWindowVisibilityChanged((payload) => {
            watchStatsTracker.setWindowVisibility(payload);
            setBossHidden(bossVisibility.applyLiveEvent(payload.bossHidden));
          })
        : () => {};

    const unlistenAuth = window.livehub.onAuthStatusChanged(({ status, changedPlatform }) => {
      applyAuthStatusUpdate(status, changedPlatform);
    });

    if (typeof window.livehub.getCastStatus === 'function') {
      void window.livehub
        .getCastStatus()
        .then((st) => {
          if (mounted) setCastStatus(st);
        })
        .catch(() => {});
    }

    const unlistenCastStatus =
      typeof window.livehub.onCastStatusChanged === 'function'
        ? window.livehub.onCastStatusChanged((st) => {
            if (mounted) setCastStatus(st);
          })
        : () => {};

    const unlistenCastRemoteCmd =
      typeof window.livehub.onCastRemoteCommand === 'function'
        ? window.livehub.onCastRemoteCommand((cmd, authoritativeState) => {
            if (!authoritativeState) {
              if (cmd.type === 'select-channel') paneNavigation.invalidate(cmd.slotIndex ?? 0);
              setSettings((prev) => applyCastRemoteCommandToSettings(prev, channelsRef.current, cmd));
              return;
            }
            const revision = authoritativeState.revision ?? 0;
            if (revision <= adoptedRemoteRevisionRef.current) return;
            if (cmd.type === 'select-channel') paneNavigation.invalidate(cmd.slotIndex ?? 0);
            adoptedRemoteRevisionRef.current = revision;
            stateRevisionRef.current = Math.max(stateRevisionRef.current, revision);
            if (!hydratedRef.current) {
              pendingRemoteRef.current.push({ cmd, state: authoritativeState });
              return;
            }
            const currentChannels = channelsRef.current;
            setSettings((prev) => {
              const merged = mergeCastRemoteSettings(prev, authoritativeState.settings, cmd);
              return {
                ...merged,
                panes: reconcileLibraryPanes(merged.panes, [], currentChannels),
              };
            });
          })
        : () => {};

    const unlistenTray =
      typeof window.livehub.onTrayAction === 'function'
        ? window.livehub.onTrayAction((action) => {
            if (action === 'toggle-mute') {
              if (miniStateRef.current.active) {
                miniToggleMuteRef.current();
              } else {
                setSettings((prev) => ({ ...prev, globalMuted: !prev.globalMuted }));
              }
            } else if (action === 'toggle-mini-window') {
              if (miniStateRef.current.active) {
                void exitMiniModeRef.current();
              } else {
                void enterMiniModeRef.current();
              }
            } else if (action === 'open-settings') {
              setWatchStatsModalOpen(false);
              setCastModalOpen(false);
              setLoginModalOpen(true);
            } else if (action === 'open-watch-stats') {
              setLoginModalOpen(false);
              setCastModalOpen(false);
              setWatchStatsModalOpen(true);
            } else if (action === 'open-cast') {
              setLoginModalOpen(false);
              setWatchStatsModalOpen(false);
              setUpdateModalOpen(false);
              setCastModalOpen(true);
            }
          })
        : () => {};

    const unlistenClose =
      typeof window.livehub.onBeforeWindowClose === 'function'
        ? window.livehub.onBeforeWindowClose(() => {
            const flushTasks: Array<Promise<unknown>> = [watchStatsTracker.flushAsync()];
            const snapshot = persistableSnapshotRef.current;
            if (snapshot) {
              flushTasks.push(
                window.livehub
                  .saveState(snapshot)
                  .then((rev) => {
                    if (typeof rev === 'number' && rev > stateRevisionRef.current) {
                      stateRevisionRef.current = rev;
                    }
                  })
              );
            }
            void Promise.allSettled(flushTasks).finally(() => {
              void window.livehub.ackBeforeClose?.();
            });
          })
        : () => {};

    const unlistenFullscreen =
      typeof window.livehub.onWindowFullScreenChanged === 'function'
        ? window.livehub.onWindowFullScreenChanged((isFs) => {
            if (!isFs) {
              setFullscreenSlotIndex(null);
              syncActiveSlotAfterMiniExit();
            }
          })
        : () => {};

    return () => {
      mounted = false;
      unlistenWatchSummary();
      unlistenLibrary();
      unlistenPersistence();
      unlistenRecovery();
      unlistenLiveStatuses();
      unlistenBoss();
      unlistenWindowVisibility();
      unlistenAuth();
      unlistenCastStatus();
      unlistenCastRemoteCmd();
      unlistenTray();
      unlistenClose();
      unlistenFullscreen();
    };
  }, [adoptLibrarySnapshot, applyAuthStatusUpdate, paneNavigation, setSettings]);

  // Register unload flush once (using latest refs) + debounced disk persistence
  useEffect(() => {
    const flushNow = () => {
      watchStatsTracker.flushNow();
      const snapshot = persistableSnapshotRef.current;
      if (snapshot) void window.livehub.saveState(snapshot);
    };
    window.addEventListener('beforeunload', flushNow);
    return () => {
      window.removeEventListener('beforeunload', flushNow);
    };
  }, []);

  useEffect(() => {
    const payload = persistableSnapshotRef.current;
    if (!payload) return;
    const delayMs = castStatus?.listening ? 90 : 420;
    const timer = window.setTimeout(() => {
      void window.livehub.saveState(payload).then((rev) => {
        if (typeof rev === 'number' && rev > stateRevisionRef.current) {
          stateRevisionRef.current = rev;
        }
      });
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [channels, settings, hydrated, castStatus?.listening]);

  const refreshLiveStatuses = useCallback(async (targetList?: Channel[]) => {
    const rawList = targetList ?? channelsRef.current;
    const list = rawList.filter(
      (c): c is Channel & { platform: PlatformId } =>
        isLivePlatform(c.platform) && c.roomId.trim().toLowerCase() !== 'home'
    );
    if (
      list.length === 0 ||
      typeof window.livehub?.checkLiveStatuses !== 'function'
    ) {
      return;
    }
    if (!targetList && checkingStatusesRef.current) return;
    if (!targetList) {
      checkingStatusesRef.current = true;
      lastStatusCheckAtRef.current = Date.now();
      setCheckingStatuses(true);
    }
    try {
      const res = await window.livehub.checkLiveStatuses(
        list.map((c) => ({
          id: c.id,
          platform: c.platform,
          roomId: c.roomId,
          ...(c.platform === 'xiaohongshu' ? { roomUrl: c.url } : {}),
        }))
      );
      const currentChannels = channelsRef.current;
      const currentById = new Map(currentChannels.map((c) => [c.id, c]));
      const { customGroups, hiddenDefaultGroups } = latestLibraryRef.current ?? settingsRef.current;
      const visibleGroups = getVisibleGroups(customGroups, hiddenDefaultGroups, currentChannels);
      const entries = list.flatMap((expected): ChannelMetaEnrichment[] => {
        const info = res[expected.id];
        const current = currentById.get(expected.id);
        if (!info || (info.roomId && info.roomId !== expected.roomId)) return [];
        const entry = {
          channelId: expected.id,
          expectedPlatform: expected.platform,
          expectedRoomId: expected.roomId,
          expectedUrl: expected.url,
          anchorName: info.anchorName,
          category: info.category,
          liveTitle: info.title ?? '',
          hostId: info.hostId,
        };
        const next = enrichLibraryChannel(current, entry, visibleGroups);
        return next && next !== current ? [entry] : [];
      });
      if (entries.length) await applyLibraryOperation({ type: 'enrich-channels-meta-batch', entries });

    } catch {
      // Ignore transient network failures
    } finally {
      if (!targetList) {
        checkingStatusesRef.current = false;
        setCheckingStatuses(false);
      }
    }
  }, [applyLibraryOperation]);

  // Smooth Apple-style opening curtain reveal once state is hydrated
  useEffect(() => {
    if (!hydrated) return;
    const leaveTimer = window.setTimeout(() => setSplashStage('leaving'), 260);
    const goneTimer = window.setTimeout(() => setSplashStage('gone'), 760);
    return () => {
      window.clearTimeout(leaveTimer);
      window.clearTimeout(goneTimer);
    };
  }, [hydrated]);

  // Auto-check all channels on startup and every 60s (pauses when window is hidden or sidebar is collapsed)
  useEffect(() => {
    if (!hydrated) return;
    void refreshLiveStatuses();
    const timer = window.setInterval(() => {
      if (document.hidden || bossHiddenRef.current || settingsRef.current.sidebarCollapsed) {
        return;
      }
      void refreshLiveStatuses();
    }, 60_000);
    const onVisibility = () => {
      if (
        !document.hidden &&
        !bossHiddenRef.current &&
        !settingsRef.current.sidebarCollapsed &&
        Date.now() - lastStatusCheckAtRef.current >= 45_000
      ) {
        void refreshLiveStatuses();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [hydrated, refreshLiveStatuses]);

  // Refresh immediately when sidebar is reopened or boss-key returns after a pause
  useEffect(() => {
    if (!hydrated || bossHidden || settings.sidebarCollapsed || document.hidden) return;
    if (Date.now() - lastStatusCheckAtRef.current >= 45_000) {
      void refreshLiveStatuses();
    }
  }, [hydrated, bossHidden, settings.sidebarCollapsed, refreshLiveStatuses]);

  const visibleCount = getVisibleSlotCount(settings);
  const stageMainSlotIndex = resolveStageMainSlotIndex(settings);
  const playingChannelIds = useMemo(() => {
    const ids = new Set<string>();
    settings.panes.slice(0, visibleCount).forEach((p) => {
      if (p.channelId && p.url) ids.add(p.channelId);
    });
    return ids;
  }, [visibleCount, settings.panes]);

  const handlePromoteStageMain = useCallback((slotIndex: number) => {
    const current = settingsRef.current;
    const promotion = promoteStageMainInSettings(current, slotIndex);
    if (!promotion.promoted) return;

    setLayoutState((prev) => {
      const result = prev.settings === current ? promotion : promoteStageMainInSettings(prev.settings, slotIndex);
      if (!result.promoted) return prev;
      return {
        settings: result.settings,
        stageDockOrder: syncStageDockOrder(
          prev.stageDockOrder, getVisibleSlotCount(result.settings), result.nextMain, result.prevMain
        ),
      };
    });
    setActiveSlotIndex(slotIndex);
    setMaximizedSlotIndex((cur) => (cur !== null && cur !== slotIndex ? null : cur));
  }, []);

  const loadUrlInPane = useCallback(
    (
      slotIndex: number,
      url: string,
      title?: string,
      channelId: string | null = null,
      explicitPlatform?: ChannelPlatform | null,
      modeOverride?: PaneViewMode
    ) => {
      paneNavigation.invalidate(slotIndex);
      const parsed = explicitPlatform ? null : parseLiveInput(url);
      const platform: ChannelPlatform | null =
        explicitPlatform ?? (parsed?.ok ? parsed.platform : 'web');
      const matchedBookmark =
        !channelId && platform && platform !== 'web'
          ? (() => {
              const p = parsed?.ok ? parsed : parseLiveInput(url, platform);
              if (!p.ok || p.roomId === 'home') return undefined;
              return findMatchingLiveChannel(channelsRef.current, {
                platform: p.platform,
                roomId: p.roomId,
                url,
              });
            })()
          : undefined;
      const effectiveChannelId = channelId ?? matchedBookmark?.id ?? null;
      const platformMeta = platform ? getChannelPlatformMeta(platform) : null;
      setSettings((prev) => {
        const nextPanes = prev.panes.map((p) =>
          p.slotIndex === slotIndex
            ? {
                ...p,
                url,
                channelId: effectiveChannelId,
                platform,
                ...(modeOverride ? { mode: modeOverride } : {}),
                title: matchedBookmark?.name || title || platformMeta?.name || '直播间',
                preferredQualityId: undefined,
                preferredLineId: undefined,
              }
            : p
        );
        return { ...prev, panes: nextPanes };
      });
      setActiveSlotIndex(slotIndex);
    },
    [paneNavigation]
  );

  const loadChannelInPane = useCallback(
    (slotIndex: number, channel: Channel) => {
      loadUrlInPane(slotIndex, channel.url, channel.name, channel.id, channel.platform);
    },
    [loadUrlInPane]
  );

  /**
   * Switching a pane away from a streamer ends that pane's recording. Ask
   * first, because losing an hour of recording to a misclick is not recoverable.
   */
  const [recordingStorageNotice, setRecordingStorageNotice] = useState<string | null>(null);

  const [recordingSwitchConfirm, setRecordingSwitchConfirm] = useState<{
    slotIndex: number;
    resolve: (ok: boolean) => void;
  } | null>(null);

  const confirmStopRecordingForPane = useCallback(
    async (slotIndex: number): Promise<boolean> => {
      const pane = settings.panes[slotIndex];
      if (!pane?.uid) return true;
      const info = await window.livehub.getRecordingInfo(pane.uid);
      if (!info || info.state !== 'recording') return true;

      const approved = await new Promise<boolean>((resolve) => {
        setRecordingSwitchConfirm({ slotIndex, resolve });
      });
      if (!approved) return false;

      await window.livehub.stopPaneRecording(pane.uid);
      await window.livehub.awaitPaneRecording(pane.uid, 5000);
      return true;
    },
    [settings.panes]
  );

  const handleUpdateSidebarShortcut = useCallback(
    async (accelerator: string): Promise<{ ok: boolean; error?: string }> => {
      const res = await window.livehub.setSidebarShortcut(accelerator);
      if (res.ok) {
        setSettings((prev) => ({ ...prev, sidebarShortcut: accelerator || undefined }));
      }
      return res;
    },
    []
  );

  // Global shortcut registered in the main process toggles the sidebar here.
  useEffect(() => {
    return window.livehub.onToggleSidebarShortcut(() => {
      setSettings((prev) => ({ ...prev, sidebarCollapsed: !prev.sidebarCollapsed }));
    });
  }, []);

  // Crash recovery runs in the main process at startup; announce it once the
  // renderer mounts so the user knows a take was salvaged.
  useEffect(() => {
    let cancelled = false;
    void window.livehub
      .recoverPendingRecordings()
      .then((recovered) => {
        if (cancelled || recovered.length === 0) return;
        setRecordingStorageNotice(
          `已恢复 ${recovered.length} 个未完成的录制：\n` +
            recovered.map((r) => r.filePath).join('\n')
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const handleOpenRecordingDir = useCallback(async () => {
    const [opened, usage] = await Promise.all([
      window.livehub.openRecordingDir(),
      window.livehub.getRecordDirUsage(),
    ]);
    const limitGb = settings.recordDiskWarnGb ?? RECORD_SETTING_DEFAULTS.recordDiskWarnGb;
    const usedGb = usage.totalBytes / (1024 * 1024 * 1024);
    if (usage.fileCount > 0 && usedGb >= limitGb) {
      setRecordingStorageNotice(
        `录制目录已占用 ${usedGb.toFixed(1)} GB（${usage.fileCount} 个文件），超过 ${limitGb} GB 提醒阈值。`
      );
    } else if (!opened) {
      setRecordingStorageNotice('无法打开录制文件夹，请检查录制目录设置。');
    }
  }, [settings.recordDiskWarnGb]);

  const handleSelectChannelById = useCallback(
    (slotIndex: number, channelId: string) => {
      const chosen = channelsRef.current.find((c) => c.id === channelId);
      if (!chosen) return;
      void (async () => {
        const proceed = await confirmStopRecordingForPane(slotIndex);
        if (proceed) {
          loadChannelInPane(slotIndex, chosen);
        }
      })();
    },
    [loadChannelInPane, confirmStopRecordingForPane]
  );

  const openChannelSmart = useCallback(
    (channel: Channel, plannedSlot?: number) => {
      const current = settingsRef.current;
      const targetSlot = plannedSlot ?? pickChannelOpenSlot(current, activeSlotRef.current, channel.id);
      if (targetSlot >= getVisibleSlotCount(current)) return;
      const pane = current.panes[targetSlot];
      if (pane?.channelId === channel.id && pane.url) {
        if (pane.url !== channel.url) loadChannelInPane(targetSlot, channel);
        if (current.layout === 'stage' && targetSlot !== resolveStageMainSlotIndex(current)) {
          handlePromoteStageMain(targetSlot);
        } else if (pane.url === channel.url) {
          setActiveSlotIndex(targetSlot);
        }
        return;
      }

      loadChannelInPane(targetSlot, channel);
    },
    [handlePromoteStageMain, loadChannelInPane]
  );

  const openUnbookmarkedStreamerSmart = useCallback(
    (item: { platform: PlatformId; roomId: string; url: string; displayName: string }) => {
      const current = settingsRef.current;
      const visibleCount = getVisibleSlotCount(current);
      const visiblePanes = current.panes.slice(0, visibleCount);
      const activeSlotIndex = activeSlotRef.current;
      const normUrl = item.url.trim().toLowerCase();
      const existing = visiblePanes.find((p) => {
        if (!p.url) return false;
        if (p.url.trim().toLowerCase() === normUrl) return true;
        if (current.layout !== 'stage' || p.platform !== item.platform) return false;
        const parsed = parseLiveInput(p.url, item.platform);
        return parsed.ok && parsed.platform === item.platform && parsed.roomId === item.roomId;
      });
      if (existing) {
        if (current.layout === 'stage' && existing.slotIndex !== resolveStageMainSlotIndex(current)) {
          handlePromoteStageMain(existing.slotIndex);
        } else {
          setActiveSlotIndex(existing.slotIndex);
        }
        return;
      }
      const activePane = visiblePanes.find((p) => p.slotIndex === activeSlotIndex);
      const targetSlot =
        (activePane && !activePane.url ? activePane.slotIndex : null) ??
        visiblePanes.find((p) => !p.url)?.slotIndex ??
        (activeSlotIndex < visibleCount ? activeSlotIndex : 0);

      loadUrlInPane(targetSlot, item.url, item.displayName, null, item.platform);
    },
    [handlePromoteStageMain, loadUrlInPane]
  );

  const handleAddChannel = useCallback(
    async (channel: Channel, openImmediately = true, bindSlotIndex?: number, canBind?: () => boolean) => {
      const isCurrent = bindSlotIndex === undefined ? undefined : paneNavigation.capture(bindSlotIndex);
      const opening = openImmediately && bindSlotIndex === undefined
        ? paneNavigation.captureChannelOpening(
            settingsRef.current, activeSlotRef.current, findMatchingLiveChannel(channelsRef.current, channel)?.id
          )
        : undefined;
      if (canBind && !canBind()) return { ok: false, error: '当前窗格已切换' };
      const result = await applyLibraryOperation({ type: 'add-channel', channel }).catch(() => null);
      if (!result?.ok || !result.channel) return { ok: false, error: result?.error };
      const savedId = result.channel.id;
      const saved = channelsRef.current.find((item) => item.id === savedId);
      if (!saved) return { ok: false, error: '频道已删除' };
      if (bindSlotIndex !== undefined && isCurrent) {
        setSettings((prev) => {
          if (!isCurrent() || (canBind && !canBind())) return prev;
          const channel = channelsRef.current.find((item) => item.id === savedId);
          if (!channel) return prev;
          return {
            ...prev,
            panes: prev.panes.map((pane) => pane.slotIndex === bindSlotIndex ? {
              ...pane, channelId: channel.id, platform: channel.platform, url: channel.url, title: channel.name,
            } : pane),
          };
        });
      }
      void refreshLiveStatuses([saved]);
      if (opening?.isCurrent()) openChannelSmart(saved, opening.slotIndex);
      else if (openImmediately && isCurrent?.()) openChannelSmart(saved, bindSlotIndex);
      return { ok: true, persisted: result.persisted };
    },
    [applyLibraryOperation, openChannelSmart, paneNavigation, refreshLiveStatuses, setSettings]
  );

  const handleBookmarkFromPane = useCallback(
    (channel: Channel, slotIndex: number, canBind: () => boolean) =>
      handleAddChannel(channel, false, slotIndex, canBind),
    [handleAddChannel]
  );

  const submitLibraryOperation = useCallback((op: ChannelLibraryOperation) => {
    void applyLibraryOperation(op).catch(() => {});
  }, [applyLibraryOperation]);

  const handleRemoveChannel = useCallback((channelId: string) => {
    submitLibraryOperation({ type: 'delete-channel', channelId });
  }, [submitLibraryOperation]);

  const handleTogglePin = useCallback((channelId: string) => {
    const current = channelsRef.current.find((channel) => channel.id === channelId);
    if (current) submitLibraryOperation({ type: 'set-pinned', channelId, pinned: !current.pinned });
  }, [submitLibraryOperation]);

  const handleReorderChannels = useCallback(
    (channelId: string, targetChannelId: string, position: 'before' | 'after') => {
      if (!channelId || !targetChannelId || channelId === targetChannelId) return;
      submitLibraryOperation({ type: 'move-channel', channelId, targetChannelId, position });
    },
    [submitLibraryOperation]
  );

  const handleChangeChannelSortMode = useCallback((mode: ChannelSortMode) => {
    setSettings((prev) => ({ ...prev, channelSortMode: mode }));
  }, [setSettings]);

  const handleRenameChannel = useCallback((channelId: string, name: string, group?: string) => {
    if (name.trim()) submitLibraryOperation({ type: 'rename-channel', channelId, name, group });
  }, [submitLibraryOperation]);

  const handleRoomMeta = useCallback(
    (binding: PaneRoomBinding, result: DirectStreamResult) => {
      const { slotIndex, navigationGeneration, channelId, expectedUrl, platform, roomId } = binding;
      const pane = settingsRef.current.panes[slotIndex];
      if (paneNavigation.getGeneration(slotIndex) !== navigationGeneration ||
          pane?.channelId !== channelId || pane.url !== expectedUrl || pane.platform !== platform) return;

      const channel = channelsRef.current.find((item) => item.id === channelId);
      if (!channel || channel.platform !== platform || channel.roomId !== roomId || channel.url !== expectedUrl) return;
      const { playerObservation, category, title, anchorName, hostId, status } = result;
      if (!playerObservation) return;
      if (status === 'live' || status === 'offline') {
        void window.livehub.reportPlayerLiveStatus({
          channelId, platform, roomId, expectedUrl, status, title, anchorName, hostId, category,
          observation: playerObservation,
        }).catch(() => {});
      }
      const entry = {
        channelId, expectedPlatform: platform, expectedRoomId: roomId, expectedUrl,
        expectedTargetVersion: playerObservation.targetVersion,
        category, liveTitle: category ? title : undefined, anchorName, hostId,
      };
      const { customGroups, hiddenDefaultGroups } = latestLibraryRef.current ?? settingsRef.current;
      const groups = getVisibleGroups(customGroups, hiddenDefaultGroups, channelsRef.current);
      if (enrichLibraryChannel(channel, entry, groups) !== channel) {
        submitLibraryOperation({ type: 'enrich-channel-meta', ...entry });
      }
    },
    [paneNavigation, submitLibraryOperation]
  );

  const handleAddGroup = useCallback((name: string) => {
    submitLibraryOperation({ type: 'create-group', name });
  }, [submitLibraryOperation]);

  const handleRemoveGroup = useCallback((name: string) => {
    submitLibraryOperation({ type: 'delete-group', name });
  }, [submitLibraryOperation]);

  const handleRenameGroup = useCallback((oldName: string, newName: string) => {
    submitLibraryOperation({ type: 'rename-group', oldName, newName });
  }, [submitLibraryOperation]);

  const handleRestoreDefaultGroups = useCallback(() => {
    submitLibraryOperation({ type: 'restore-default-groups' });
  }, [submitLibraryOperation]);

  const handleImportChannels = useCallback(
    async (imported: Channel[], importedGroups: string[] = []) => {
      const previousIds = new Set(channelsRef.current.map((channel) => channel.id));
      const result = await applyLibraryOperation({
        type: 'import-channels', channels: imported, customGroups: importedGroups,
      });
      if (!result.ok || !result.importCounts) throw new Error(result.error || '导入失败');
      const added = result.snapshot.channels.filter((channel) => !previousIds.has(channel.id));
      if (added.length) void refreshLiveStatuses(added);
      return { ...result.importCounts, persisted: result.persisted };
    },
    [applyLibraryOperation, refreshLiveStatuses]
  );

  const handleToggleMute = useCallback((slotIndex: number) => {
    setSettings((prev) => {
      // If globally muted, clicking unmute on a specific pane unmutes ONLY that pane cleanly
      if (prev.globalMuted) {
        return {
          ...prev,
          globalMuted: false,
          soloSlotIndex: null,
          panes: prev.panes.map((p) => ({
            ...p,
            muted: p.slotIndex === slotIndex ? false : true,
          })),
        };
      }
      if (prev.soloSlotIndex !== null && prev.soloSlotIndex !== slotIndex) {
        return {
          ...prev,
          globalMuted: false,
          soloSlotIndex: null,
          panes: prev.panes.map((p) =>
            p.slotIndex === slotIndex ? { ...p, muted: false } : p
          ),
        };
      }
      if (prev.soloSlotIndex === slotIndex) {
        return {
          ...prev,
          soloSlotIndex: null,
          panes: prev.panes.map((p) =>
            p.slotIndex === slotIndex ? { ...p, muted: true } : p
          ),
        };
      }
      return {
        ...prev,
        globalMuted: false,
        panes: prev.panes.map((p) =>
          p.slotIndex === slotIndex ? { ...p, muted: !p.muted } : p
        ),
      };
    });
  }, []);

  const handleToggleSolo = useCallback((slotIndex: number) => {
    setSettings((prev) => ({
      ...prev,
      globalMuted: false,
      soloSlotIndex: prev.soloSlotIndex === slotIndex ? null : slotIndex,
    }));
  }, []);

  const handleToggleMode = useCallback((slotIndex: number, mode: PaneViewMode) => {
    setSettings((prev) => ({
      ...prev,
      panes: prev.panes.map((p) => (p.slotIndex === slotIndex ? { ...p, mode } : p)),
    }));
  }, []);

  const handleUpdatePanePrefs = useCallback(
    (
      slotIndex: number,
      patch: Partial<
        Pick<
          PaneSlot,
          | 'volume'
          | 'fitMode'
          | 'preferredQualityId'
          | 'preferredLineId'
          | 'danmakuEnabled'
          | 'webZoom'
          | 'webUserAgentMode'
        >
      >
    ) => {
      setSettings((prev) => ({
        ...prev,
        panes: prev.panes.map((p) => (p.slotIndex === slotIndex ? { ...p, ...patch } : p)),
      }));
    },
    []
  );

  const handleUpdateTitle = useCallback((slotIndex: number, title: string) => {
    setSettings((prev) => {
      const target = prev.panes[slotIndex];
      if (!target || target.title === title) return prev;
      if (target.channelId) {
        const ch = channelsRef.current.find((c) => c.id === target.channelId);
        if (ch?.remarkLocked) return prev;
      }
      return {
        ...prev,
        panes: prev.panes.map((p) => (p.slotIndex === slotIndex ? { ...p, title } : p)),
      };
    });
  }, []);

  const handleClearPane = useCallback((slotIndex: number) => {
    paneNavigation.invalidate(slotIndex);
    setMaximizedSlotIndex((cur) => (cur === slotIndex ? null : cur));
    setFullscreenSlotIndex((cur) => {
      if (cur === slotIndex) {
        void window.livehub?.setPlayerWindowFullScreen?.(false);
        return null;
      }
      return cur;
    });
    setSettings((prev) => ({
      ...prev,
      soloSlotIndex: prev.soloSlotIndex === slotIndex ? null : prev.soloSlotIndex,
      panes: prev.panes.map((p) =>
        p.slotIndex === slotIndex
          ? {
              ...p,
              channelId: null,
              url: null,
              platform: null,
              title: `画面 ${slotIndex + 1}`,
              preferredQualityId: undefined,
              preferredLineId: undefined,
              webZoom: undefined,
              webUserAgentMode: undefined,
            }
          : p
      ),
    }));
  }, [paneNavigation]);

  const handleSwapPanes = useCallback((fromSlot: number, toSlot: number) => {
    if (fromSlot === toSlot) return;
    const current = settingsRef.current;
    if (current.layout === 'stage') {
      const mainSlot = resolveStageMainSlotIndex(current);
      const dockSlot = fromSlot === mainSlot ? toSlot : toSlot === mainSlot ? fromSlot : null;
      if (dockSlot !== null && Number.isInteger(dockSlot) && dockSlot >= 0 && dockSlot < getVisibleSlotCount(current)) {
        handlePromoteStageMain(dockSlot);
        return;
      }
    }
    paneNavigation.invalidate(fromSlot);
    paneNavigation.invalidate(toSlot);
    setSettings((prev) => {
      const a = prev.panes[fromSlot];
      const b = prev.panes[toSlot];
      if (!a || !b) return prev;
      const nextPanes = prev.panes.map((p) => {
        if (p.slotIndex === fromSlot) {
          return { ...b, slotIndex: fromSlot };
        }
        if (p.slotIndex === toSlot) {
          return { ...a, slotIndex: toSlot };
        }
        return p;
      });
      let nextSolo = prev.soloSlotIndex;
      if (nextSolo === fromSlot) nextSolo = toSlot;
      else if (nextSolo === toSlot) nextSolo = fromSlot;
      return { ...prev, panes: nextPanes, soloSlotIndex: nextSolo };
    });
    setMaximizedSlotIndex((cur) => {
      if (cur === fromSlot) return toSlot;
      if (cur === toSlot) return fromSlot;
      return cur;
    });
    setFullscreenSlotIndex((cur) => {
      if (cur === fromSlot) return toSlot;
      if (cur === toSlot) return fromSlot;
      return cur;
    });
    setActiveSlotIndex(toSlot);
  }, [handlePromoteStageMain, paneNavigation]);

  const handleUpdateCastConfig = useCallback(async (patch: CastConfigPatch, desktopSettings?: AppSettings) => {
    if (typeof window.livehub?.updateCastConfig !== 'function') return;
    const expectedCastTarget = (desktopSettings ?? settingsRef.current).castTargetSlotIndex;
    const desktopState = desktopSettings && {
      channels: channelsRef.current,
      settings: desktopSettings,
      revision: persistableSnapshotRef.current?.revision,
    };
    const next = await window.livehub.updateCastConfig(patch, desktopState);
    setCastStatus(next);
    setSettings((prev) => ({
      ...prev,
      ...(next.bindAddress ? { castBindAddress: next.bindAddress } : {}),
      castPort: next.port,
      castTargetSlotIndex: prev.castTargetSlotIndex === expectedCastTarget
        ? next.targetSlotIndex
        : prev.castTargetSlotIndex,
      castLocalSuspend: next.localSuspendOnPlaying,
      castDanmakuScale: next.tvDanmakuScale,
    }));
  }, [setSettings]);

  const exitSlotFullscreen = useCallback(() => {
    setFullscreenSlotIndex(null);
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    void window.livehub?.setPlayerWindowFullScreen?.(false);
  }, []);

  const clearHiddenSlots = useCallback((nextCount: number) => {
    for (let slot = nextCount; slot < settingsRef.current.panes.length; slot += 1) paneNavigation.invalidate(slot);
    watchStatsTracker.clearInactiveSlotsFrom(nextCount);
    setMaximizedSlotIndex((cur) => (cur !== null && cur >= nextCount ? null : cur));
    if (fullscreenSlotRef.current !== null && fullscreenSlotRef.current >= nextCount) {
      exitSlotFullscreen();
    }
    setActiveSlotIndex((cur) => (cur >= nextCount ? 0 : cur));
  }, [exitSlotFullscreen, paneNavigation]);

  const handleChangeStageDockCount = useCallback((delta: -1 | 1) => {
    const current = settingsRef.current;
    if (current.layout !== 'stage') return;
    const dockCount = clampStageDockCount(current.stageDockCount);
    const nextDockCount = clampStageDockCount(dockCount + delta);
    if (nextDockCount === dockCount) return;

    const result = resizeStageDockInSettings(current, nextDockCount, stageDockOrder);
    const { migratedSlots, nextVisibleCount } = result;
    if (nextDockCount < dockCount) {
      for (let slot = nextVisibleCount; slot < current.panes.length; slot += 1) paneNavigation.invalidate(slot);
      if (migratedSlots) paneNavigation.invalidate(migratedSlots.to);
    }
    let castTarget: number | null = null;
    if (castStatus?.listening && migratedSlots) {
      if (castStatus.targetSlotIndex === migratedSlots.from) castTarget = migratedSlots.to;
      else if (castStatus.targetSlotIndex === migratedSlots.to) castTarget = migratedSlots.from;
    }
    const nextSettings = castTarget === null
      ? result.settings
      : { ...result.settings, castTargetSlotIndex: castTarget };

    setLayoutState({ settings: nextSettings, stageDockOrder: result.dockOrder });
    if (nextDockCount < dockCount) {
      watchStatsTracker.clearInactiveSlotsFrom(nextVisibleCount);
      const remapVisibleSlot = (slot: number | null) => {
        if (migratedSlots && slot === migratedSlots.from) return migratedSlots.to;
        return slot !== null && slot >= nextVisibleCount ? null : slot;
      };
      const nextMain = resolveStageMainSlotIndex(nextSettings);
      setActiveSlotIndex((cur) => remapVisibleSlot(cur) ?? nextMain);
      setMaximizedSlotIndex(remapVisibleSlot);
      const fullscreenSlot = fullscreenSlotRef.current;
      const nextFullscreenSlot = remapVisibleSlot(fullscreenSlot);
      if (nextFullscreenSlot === null && fullscreenSlot !== null) exitSlotFullscreen();
      else if (nextFullscreenSlot !== fullscreenSlot) setFullscreenSlotIndex(nextFullscreenSlot);
    }
    if (castTarget !== null) {
      void handleUpdateCastConfig({ targetSlotIndex: castTarget }, nextSettings).catch((error) => {
        console.error('缩减副屏后更新投屏目标失败', error);
      });
    }
  }, [paneNavigation, castStatus, exitSlotFullscreen, handleUpdateCastConfig, stageDockOrder]);

  const handleChangeLayout = useCallback((layout: LayoutMode) => {
    const current = settingsRef.current;
    if (layout === 'stage' && current.layout === 'stage') return;
    const nextCount = getVisibleSlotCount({ layout, stageDockCount: current.stageDockCount });
    const activeSlot = activeSlotRef.current;
    clearHiddenSlots(nextCount);
    setSettings((prev) => {
      const next = { ...prev, layout };
      const visibleCount = getVisibleSlotCount(next);
      if (next.soloSlotIndex !== null && next.soloSlotIndex >= visibleCount) next.soloSlotIndex = null;

      if (layout === 'stage') {
        next.stageDockCount = clampStageDockCount(prev.stageDockCount);
        next.stageMainSlotIndex = activeSlot < visibleCount && prev.panes[activeSlot]?.url
          ? activeSlot
          : resolveStageMainSlotIndex(next);
        next.splitRatios = { col: prev.splitRatios?.col ?? 50, row: DEFAULT_STAGE_ROW_RATIO };
        return next;
      }

      next.splitRatios =
        layout === '1+2'
          ? { col: 64, row: prev.layout === 'stage' ? 50 : prev.splitRatios?.row ?? 50 }
          : { col: 50, row: 50 };
      return next;
    });
  }, [clearHiddenSlots, setSettings]);

  const handleToggleMaximize = useCallback((slotIndex: number) => {
    setMaximizedSlotIndex((cur) => (cur === slotIndex ? null : slotIndex));
    setActiveSlotIndex(slotIndex);
  }, []);

  const castSuspendedSlotIndex = castStatus?.localSuspendActive ? castStatus.targetSlotIndex : null;
  castSuspendedSlotRef.current = castSuspendedSlotIndex;

  const canEnterMiniMode = useMemo(() => {
    const res = resolveMiniTargetSlot(settings, {
      fullscreenSlotIndex,
      maximizedSlotIndex,
      activeSlotIndex,
      castSuspendedSlotIndex,
    });
    return res.slotIndex !== null;
  }, [settings, fullscreenSlotIndex, maximizedSlotIndex, activeSlotIndex, castSuspendedSlotIndex]);

  const handleExitMiniMode = useCallback(async () => {
    if (typeof window.livehub?.setMiniMode !== 'function') return;
    const next = await window.livehub.setMiniMode(false).catch(() => null);
    if (next) {
      setMiniState(next);
    }
    setMiniAudioOverride(null);
    syncActiveSlotAfterMiniExit();
  }, [syncActiveSlotAfterMiniExit]);

  const handleEnterMiniMode = useCallback(
    async (requestedSlotIndex?: number) => {
      if (typeof window.livehub?.setMiniMode !== 'function') return;
      const target = resolveMiniTargetSlot(settingsRef.current, {
        requestedSlotIndex,
        fullscreenSlotIndex: fullscreenSlotRef.current,
        maximizedSlotIndex: maximizedSlotRef.current,
        activeSlotIndex: activeSlotRef.current,
        castSuspendedSlotIndex: castSuspendedSlotRef.current,
      });
      if (target.slotIndex === null) {
        showMiniNotice(
          target.reason === 'cast-suspended'
            ? '该画面正在电视大屏省流播放，请先恢复本机同看'
            : '请先打开一个直播间或网页再开启小窗播放'
        );
        return;
      }

      setLoginModalOpen(false);
      setWatchStatsModalOpen(false);
      setCastModalOpen(false);
      setUpdateModalOpen(false);

      if (document.fullscreenElement) {
        await document.exitFullscreen().catch(() => {});
      }

      const initialAudio = resolveMiniAudioState(target.slotIndex, settingsRef.current, {
        miniSlotIndex: null,
        miniOverride: null,
        bossHidden: false,
      });
      setMiniAudioOverride({
        muted: initialAudio.effectiveMuted,
        volume: initialAudio.effectiveVolume,
      });
      setActiveSlotIndex(target.slotIndex);

      const next = await window.livehub.setMiniMode(true, target.slotIndex).catch(() => null);
      if (next) {
        setMiniState(next);
        if (next.active) {
          setFullscreenSlotIndex(null);
        } else {
          setMiniAudioOverride(null);
          if (next.error) showMiniNotice(next.error);
        }
      }
    },
    [showMiniNotice]
  );

  const handleSwitchMiniSlot = useCallback(
    async (nextSlotIndex: number) => {
      if (typeof window.livehub?.setMiniMode !== 'function') return;
      const target = resolveMiniTargetSlot(settingsRef.current, {
        requestedSlotIndex: nextSlotIndex,
        castSuspendedSlotIndex: castSuspendedSlotRef.current,
      });
      if (target.slotIndex === null) {
        if (target.reason === 'cast-suspended') {
          showMiniNotice('该画面正在电视大屏省流播放，暂无法切入小窗');
        }
        return;
      }
      const nextPane = settingsRef.current.panes[target.slotIndex];
      const nextVolume = Math.max(0, Math.min(1, Number.isFinite(nextPane?.volume) ? nextPane!.volume! : 1));
      setMiniAudioOverride((prev) => ({
        muted: prev?.muted ?? false,
        volume: prev?.volume ?? nextVolume,
      }));
      setActiveSlotIndex(target.slotIndex);
      const next = await window.livehub.setMiniMode(true, target.slotIndex).catch(() => null);
      if (next) setMiniState(next);
    },
    [showMiniNotice]
  );

  const handleToggleMiniAlwaysOnTop = useCallback(async () => {
    if (typeof window.livehub?.setMiniAlwaysOnTop !== 'function') return;
    const next = await window.livehub
      .setMiniAlwaysOnTop(!miniStateRef.current.alwaysOnTop)
      .catch(() => null);
    if (next) setMiniState(next);
  }, []);

  const handleMiniToggleMute = useCallback(() => {
    setMiniAudioOverride((prev) => {
      const slot = miniStateRef.current.slotIndex;
      const paneVol =
        slot !== null && Number.isFinite(settingsRef.current.panes[slot]?.volume)
          ? settingsRef.current.panes[slot]!.volume!
          : 1;
      const curMuted = prev?.muted ?? false;
      const curVol = prev?.volume ?? paneVol;
      return {
        muted: !curMuted,
        volume: curMuted && curVol === 0 ? 0.5 : curVol,
      };
    });
  }, []);

  const handleMiniChangeVolume = useCallback((volume: number) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1));
    setMiniAudioOverride((prev) => ({
      muted: prev?.muted ?? false,
      volume: clamped,
    }));
  }, []);

  enterMiniModeRef.current = handleEnterMiniMode;
  exitMiniModeRef.current = handleExitMiniMode;
  miniToggleMuteRef.current = handleMiniToggleMute;

  // Auto-exit mini mode if the target pane was cleared or hidden by layout changes
  useEffect(() => {
    if (!miniState.active || miniState.slotIndex === null) return;
    const visCount = getVisibleSlotCount(settings);
    const targetPane = settings.panes[miniState.slotIndex];
    if (miniState.slotIndex >= visCount || !targetPane?.url) {
      void handleExitMiniMode();
    }
  }, [miniState.active, miniState.slotIndex, settings, handleExitMiniMode]);

  const handleToggleFullscreen = useCallback((slotIndex: number) => {
    if (miniStateRef.current.active) {
      void handleExitMiniMode().then(() => {
        setFullscreenSlotIndex(slotIndex);
        setActiveSlotIndex(slotIndex);
        void window.livehub?.setPlayerWindowFullScreen?.(true);
      });
      return;
    }
    const exiting = fullscreenSlotRef.current === slotIndex;
    setFullscreenSlotIndex(exiting ? null : slotIndex);
    if (exiting && document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    }
    void window.livehub?.setPlayerWindowFullScreen?.(!exiting);
    if (exiting) {
      setActiveSlotIndex(
        resolveActiveSlotAfterOverlayExit(
          slotIndex,
          maximizedSlotRef.current,
          getVisibleSlotCount(settingsRef.current)
        )
      );
    } else {
      setActiveSlotIndex(slotIndex);
    }
  }, [handleExitMiniMode]);

  // Sync HTML5 fullscreen initiated inside a <webview> (e.g. Bilibili / Douyin / YouTube player fullscreen)
  // so the pane expands to true 100vw x 100vh instead of staying clipped inside its split cell.
  const handleWebviewHtmlFullscreenChange = useCallback((slotIndex: number, entering: boolean) => {
    const reqId = ++webviewFullscreenReqRef.current;
    if (entering && miniStateRef.current.active) {
      void handleExitMiniMode().then(() => {
        if (webviewFullscreenReqRef.current !== reqId) return;
        setFullscreenSlotIndex(slotIndex);
        setActiveSlotIndex(slotIndex);
      });
      return;
    }
    setFullscreenSlotIndex((cur) => {
      if (entering) return slotIndex;
      return cur === slotIndex ? null : cur;
    });
      if (entering) {
        setActiveSlotIndex(slotIndex);
      } else {
        syncActiveSlotAfterMiniExit();
      }
    }, [handleExitMiniMode, syncActiveSlotAfterMiniExit]);

  const handleChangeRoomPlaybackDelay = useCallback((update: RoomPlaybackDelayUpdate) => {
    setSettings((prev) => {
      const delays = updateRoomPlaybackDelay(prev.roomPlaybackDelaySeconds, update);
      return delays === prev.roomPlaybackDelaySeconds
        ? prev
        : { ...prev, roomPlaybackDelaySeconds: delays };
    });
  }, []);

  const handleChangeSplitRatios = useCallback((splitRatios: SplitRatios) => {
    setSettings((prev) => ({ ...prev, splitRatios }));
  }, []);

  const handleChangeDanmakuArea = useCallback((area: DanmakuArea) => {
    setSettings((prev) => ({ ...prev, danmakuArea: area }));
  }, []);

  const handleChangeDanmakuOpacity = useCallback((opacity: number) => {
    const clamped = Math.max(0.15, Math.min(1, Math.round(opacity * 100) / 100));
    setSettings((prev) => ({ ...prev, danmakuOpacity: clamped }));
  }, []);

  const handleChangeDanmakuFontSize = useCallback((size: number) => {
    const clamped = Math.max(12, Math.min(28, Math.round(size)));
    setSettings((prev) => ({ ...prev, danmakuFontSize: clamped }));
  }, []);

  const handleChangeDanmakuSpeed = useCallback((speed: number) => {
    const clamped = Math.max(0.4, Math.min(1.6, Math.round(speed * 10) / 10));
    setSettings((prev) => ({ ...prev, danmakuSpeed: clamped }));
  }, []);

  const handleChangeDanmakuMode = useCallback((mode: DanmakuMode) => {
    setSettings((prev) => ({ ...prev, danmakuMode: mode }));
  }, []);

  const handleChangeDanmakuBlockKeywords = useCallback((keywords: string[]) => {
    setSettings((prev) => ({ ...prev, danmakuBlockKeywords: keywords }));
  }, []);

  const handleChangeDanmakuShowSuperChat = useCallback((show: boolean) => {
    setSettings((prev) => ({ ...prev, danmakuShowSuperChat: show }));
  }, []);

  const handleCycleTheme = useCallback(() => {
    setSettings((prev) => {
      const cur: ThemeMode = prev.theme ?? 'light';
      const next = THEME_CYCLE[(THEME_CYCLE.indexOf(cur) + 1) % THEME_CYCLE.length];
      return { ...prev, theme: next };
    });
  }, []);

  const handleToggleAlwaysOnTop = useCallback(async () => {
    const next = !settings.alwaysOnTop;
    const confirmed = await window.livehub.setAlwaysOnTop(next);
    setSettings((prev) => ({ ...prev, alwaysOnTop: confirmed }));
  }, [settings.alwaysOnTop]);

  const handleUpdateBossKey = useCallback(async (shortcut: string) => {
    const res = await window.livehub.setBossKeyShortcut(shortcut);
    if (res.ok) {
      setSettings((prev) => ({ ...prev, bossKeyShortcut: shortcut.trim() }));
    }
    return res;
  }, []);

  const handleLoginPlatform = useCallback((platform: PlatformId) => {
    void window.livehub.openPlatformLogin(platform);
  }, []);

  const handleRefreshAuth = useCallback(async () => {
    const next = await window.livehub.getAuthStatus();
    applyAuthStatusUpdate(next);
  }, [applyAuthStatusUpdate]);

  const handleClearPlatformCookies = useCallback(
    async (platform: PlatformId) => {
      const next = await window.livehub.clearPlatformCookies(platform);
      applyAuthStatusUpdate(next, platform);
    },
    [applyAuthStatusUpdate]
  );

  const handleReloadAllPanes = useCallback(() => {
    setReloadEpochs((epochs) => ({
      huya: (epochs.huya || 0) + 1,
      douyu: (epochs.douyu || 0) + 1,
      bilibili: (epochs.bilibili || 0) + 1,
      douyin: (epochs.douyin || 0) + 1,
      xiaohongshu: (epochs.xiaohongshu || 0) + 1,
    }));
  }, []);

  const handleCheckUpdate = useCallback(async (): Promise<AppUpdateCheckResult | null> => {
    if (checkingUpdateRef.current || typeof window.livehub?.checkForUpdates !== 'function') {
      return null;
    }
    checkingUpdateRef.current = true;
    setCheckingUpdate(true);
    try {
      const res = await window.livehub.checkForUpdates();
      setUpdateInfo(res);
      return res;
    } catch {
      return null;
    } finally {
      checkingUpdateRef.current = false;
      setCheckingUpdate(false);
    }
  }, []);

  const handleIgnoreUpdateVersion = useCallback((version: string) => {
    setSettings((prev) => ({ ...prev, ignoredUpdateVersion: version }));
  }, []);

  const handleOpenCastModal = useCallback(() => {
    setLoginModalOpen(false);
    setWatchStatsModalOpen(false);
    setUpdateModalOpen(false);
    setCastModalOpen(true);
  }, []);

  const handleRefreshRemoteQr = useCallback(async () => {
    if (typeof window.livehub?.refreshRemotePairingQr !== 'function') return;
    const next = await window.livehub.refreshRemotePairingQr();
    setCastStatus(next);
  }, []);

  const handleRefreshPadQr = useCallback(async () => {
    if (typeof window.livehub?.refreshPadPairingQr !== 'function') return;
    setCastStatus(await window.livehub.refreshPadPairingQr());
  }, []);

  const handleRespondCastPairing = useCallback(async (requestId: string, approve: boolean) => {
    if (typeof window.livehub?.respondCastPairing !== 'function') return;
    const next = await window.livehub.respondCastPairing(requestId, approve);
    setCastStatus(next);
  }, []);

  const handleRevokeCastDevice = useCallback(async (deviceId: string) => {
    if (typeof window.livehub?.revokeCastDevice !== 'function') return;
    const next = await window.livehub.revokeCastDevice(deviceId);
    setCastStatus(next);
  }, []);

  const handleStopAllCasting = useCallback(async () => {
    if (typeof window.livehub?.stopAllCasting !== 'function') return;
    const next = await window.livehub.stopAllCasting();
    setCastStatus(next);
  }, []);

  const handleResumeLocalFromCast = useCallback(() => {
    void handleUpdateCastConfig({ localSuspendOnPlaying: false });
  }, [handleUpdateCastConfig]);

  const castTvMetricsText = useMemo(() => {
    const tv = castStatus?.activeTvDevice;
    if (!tv) return undefined;
    const parts = [
      tv.protocol,
      tv.resolution,
      typeof tv.latencySec === 'number' ? `延迟 ${tv.latencySec}s` : undefined,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : undefined;
  }, [
    castStatus?.activeTvDevice?.protocol,
    castStatus?.activeTvDevice?.resolution,
    castStatus?.activeTvDevice?.latencySec,
  ]);

  // Silent background update check shortly after launch (never blocks startup or pops up abruptly)
  useEffect(() => {
    if (isMac || !hydrated || typeof window.livehub?.checkForUpdates !== 'function') return;
    const timer = window.setTimeout(() => {
      void handleCheckUpdate();
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [hydrated, handleCheckUpdate]);

  const availableUpdateVersion =
    !isMac && updateInfo?.hasUpdate &&
    updateInfo.latestVersion &&
    updateInfo.latestVersion !== settings.ignoredUpdateVersion
      ? updateInfo.latestVersion
      : null;

  // Global keyboard shortcuts: 1-4 solo, P mini-window, M mute active, R reload active, Tab cycle pane, Esc restore/close
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      const isTextInput =
        tag === 'textarea' ||
        Boolean(target?.isContentEditable) ||
        (tag === 'input' &&
          !['range', 'button', 'checkbox', 'radio'].includes(
            ((target as HTMLInputElement).type || '').toLowerCase()
          ));
      const isFormControl = isTextInput || tag === 'input' || tag === 'select';
      if (e.key !== 'Escape' && isFormControl) {
        return;
      }
      if (e.key === 'Escape' && isTextInput) {
        return;
      }

      if (e.key === 'Escape') {
        if (updateModalOpen) {
          setUpdateModalOpen(false);
          return;
        }
        if (watchStatsModalOpen) {
          setWatchStatsModalOpen(false);
          return;
        }
        if (castModalOpen) {
          setCastModalOpen(false);
          return;
        }
        if (loginModalOpen) {
          setLoginModalOpen(false);
          return;
        }
        if (fullscreenSlotIndex !== null) {
          e.preventDefault();
          setFullscreenSlotIndex(null);
          syncActiveSlotAfterMiniExit();
          if (document.fullscreenElement) {
            void document.exitFullscreen().catch(() => {});
          }
          void window.livehub?.setPlayerWindowFullScreen?.(false);
          return;
        }
        if (miniStateRef.current.active) {
          e.preventDefault();
          void handleExitMiniMode();
          return;
        }
        if (maximizedSlotIndex !== null && !document.fullscreenElement) {
          setMaximizedSlotIndex(null);
          return;
        }
        return;
      }

      if (loginModalOpen || updateModalOpen || watchStatsModalOpen || castModalOpen) return;

      if ((e.key === 'p' || e.key === 'P') && !e.repeat) {
        e.preventDefault();
        if (miniStateRef.current.active) {
          void handleExitMiniMode();
        } else {
          void handleEnterMiniMode();
        }
        return;
      }

      const isMini = miniStateRef.current.active;
      const current = settingsRef.current;
      const visibleCount = getVisibleSlotCount(current);
      if (!isMini && e.key >= '1' && e.key <= '4') {
        const idx = Number(e.key) - 1;
        if (idx < visibleCount) {
          e.preventDefault();
          setActiveSlotIndex(idx);
          handleToggleSolo(idx);
        }
        return;
      }

      if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        if (isMini) {
          handleMiniToggleMute();
        } else {
          handleToggleMute(activeSlotRef.current);
        }
        return;
      }

      if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        const slot =
          isMini && miniStateRef.current.slotIndex !== null
            ? miniStateRef.current.slotIndex
            : activeSlotRef.current;
        setSlotReloadTicks((prev) => prev.map((v, i) => (i === slot ? v + 1 : v)));
        return;
      }

      if (!isMini && e.key === 'Tab' && visibleCount > 1 && maximizedSlotIndex === null) {
        if (current.layout === 'stage') return;
        e.preventDefault();
        setActiveSlotIndex((cur) => (cur + 1) % visibleCount);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    loginModalOpen,
    updateModalOpen,
    watchStatsModalOpen,
    castModalOpen,
    fullscreenSlotIndex,
    maximizedSlotIndex,
    handleToggleSolo,
    handleToggleMute,
    handleEnterMiniMode,
    handleExitMiniMode,
    handleMiniToggleMute,
  ]);

  if (stateReadOnly && !hydrated) {
    return (
      <div className="app-shell">
        <div className="boot-curtain" role="status">
          <div className="boot-emblem">
            <div className="boot-title">状态文件暂时无法读取</div>
            <div className="boot-sub">原文件已受到保护。应用会自动重试读取。</div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      data-platform={isMac ? 'darwin' : undefined}
      className={`app-shell ${hydrated ? 'is-ready' : ''} ${
        fullscreenSlotIndex !== null ? 'is-player-fullscreen' : ''
      } ${miniState.active ? 'is-mini-window' : ''}`}
    >
      {splashStage !== 'gone' && (
        <div
          className={`boot-curtain ${splashStage === 'leaving' ? 'is-leaving' : ''}`}
          aria-hidden="true"
        >
          <div className="boot-emblem">
            <div className="boot-prism">
              <img className="boot-icon-img" src={appIconUrl} alt="YourOwn Live" draggable={false} />
            </div>
            <div className="boot-title">YourOwn Live</div>
            <div className="boot-sub">自由选择爱看的主播 · 纯净流无广告看播台</div>
          </div>
        </div>
      )}

      {/*
        Sidebar toggle pinned to the bottom-left of the video area.
        Hidden until hovered so it never competes with the picture. When the
        sidebar is open it sits to its right; when collapsed nothing is in the
        way, so it moves to the window edge.
      */}
      <div
        className={`sidebar-hotzone-region ${settings.sidebarCollapsed ? 'is-collapsed' : ''}`}
      >
        <button
          type="button"
          className="sidebar-hotzone"
          onClick={() =>
            setSettings((prev) => ({ ...prev, sidebarCollapsed: !prev.sidebarCollapsed }))
          }
          title={settings.sidebarCollapsed ? '展开主播管理栏' : '收起主播管理栏'}
          aria-label={settings.sidebarCollapsed ? '展开主播管理栏' : '收起主播管理栏'}
          aria-expanded={!settings.sidebarCollapsed}
        >
          {settings.sidebarCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          <span>{settings.sidebarCollapsed ? '主播栏' : '收起'}</span>
        </button>
      </div>

      <TopBar
        settings={settings}
        authStatus={authStatus}
        onToggleSidebar={() =>
          setSettings((prev) => ({ ...prev, sidebarCollapsed: !prev.sidebarCollapsed }))
        }
        onChangeLayout={handleChangeLayout}
        onChangeStageDockCount={handleChangeStageDockCount}
        onToggleGlobalMute={() =>
          setSettings((prev) => ({ ...prev, globalMuted: !prev.globalMuted }))
        }
        onToggleAlwaysOnTop={() => void handleToggleAlwaysOnTop()}
        canEnterMiniMode={canEnterMiniMode}
        onEnterMiniMode={() => void handleEnterMiniMode()}
        onToggleAutoQuality={() =>
          setSettings((prev) => ({
            ...prev,
            autoHighestQuality: !prev.autoHighestQuality,
          }))
        }
        onToggleHideGifts={() =>
          setSettings((prev) => ({
            ...prev,
            hideGiftEffects: !prev.hideGiftEffects,
          }))
        }
        onChangeRecordQualityMode={(mode) =>
          setSettings((prev) => applyRecordSetting(prev, { key: 'recordQualityMode', value: mode }))
        }
        onOpenCacheDir={() => {
          void window.livehub.openCacheDir();
        }}
        onChangeRecordDir={(dir) =>
          setSettings((prev) => applyRecordSetting(prev, { key: 'recordDir', value: dir }))
        }
        onChooseRecordingDir={() =>
          void window.livehub.chooseRecordingDir().then((dir) => {
            if (dir) {
              setSettings((prev) => applyRecordSetting(prev, { key: 'recordDir', value: dir }));
            }
          })
        }
        onChangeRecordDiskWarnGb={(gb) =>
          setSettings((prev) => applyRecordSetting(prev, { key: 'recordDiskWarnGb', value: gb }))
        }
        onOpenRecordingDir={() => void handleOpenRecordingDir()}
        onToggleVolumeNormalize={() =>
          setSettings((prev) => ({
            ...prev,
            volumeNormalize: !prev.volumeNormalize,
          }))
        }
        onToggleDanmaku={() =>
          setSettings((prev) => {
            const nextEnabled = !prev.danmakuEnabled;
            return {
              ...prev,
              danmakuEnabled: nextEnabled,
              panes: prev.panes.map((p) => ({ ...p, danmakuEnabled: undefined })),
            };
          })
        }
        onChangeDanmakuArea={handleChangeDanmakuArea}
        onChangeDanmakuOpacity={handleChangeDanmakuOpacity}
        onChangeDanmakuFontSize={handleChangeDanmakuFontSize}
        onChangeDanmakuSpeed={handleChangeDanmakuSpeed}
        onChangeDanmakuMode={handleChangeDanmakuMode}
        onChangeDanmakuBlockKeywords={handleChangeDanmakuBlockKeywords}
        onChangeDanmakuShowSuperChat={handleChangeDanmakuShowSuperChat}
        onCycleTheme={handleCycleTheme}
        onBossHide={() => void window.livehub.toggleBossHide()}
        watchStatsOpen={watchStatsModalOpen}
        onOpenWatchStats={() => {
          setLoginModalOpen(false);
          setUpdateModalOpen(false);
          setCastModalOpen(false);
          setWatchStatsModalOpen((v) => !v);
        }}
        castOpen={castModalOpen}
        castListening={Boolean(castStatus?.listening)}
        castTvPlaying={Boolean(castStatus?.activeTvDevice?.playing)}
        castPendingCount={castStatus?.pendingPairings.length ?? 0}
        onOpenCastModal={() => {
          setLoginModalOpen(false);
          setWatchStatsModalOpen(false);
          setUpdateModalOpen(false);
          setCastModalOpen((v) => !v);
        }}
        onOpenLoginModal={() => {
          setWatchStatsModalOpen(false);
          setCastModalOpen(false);
          setLoginModalOpen(true);
        }}
        availableUpdateVersion={availableUpdateVersion}
        onOpenUpdateModal={() => {
          setLoginModalOpen(false);
          setCastModalOpen(false);
          setUpdateModalOpen(true);
        }}
      />

      {stateWriteFailed && (
        <div role="status" className="state-persistence-warning">
          改动已应用，暂时无法写入磁盘。应用会自动重试保存。
        </div>
      )}

      <div className={`workspace ${settings.sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
        <div className={`sidebar-shell ${settings.sidebarCollapsed ? 'collapsed' : ''}`}>
          <Sidebar
            channels={channels}
            customGroups={settings.customGroups ?? []}
            hiddenDefaultGroups={settings.hiddenDefaultGroups ?? []}
            channelSortMode={settings.channelSortMode ?? 'live'}
            authStatus={authStatus}
            playingChannelIds={playingChannelIds}
            liveStatuses={liveStatuses}
            watchSecondsLookup={watchSecondsLookup}
            checkingStatuses={checkingStatuses}
            onRefreshLiveStatuses={() => void refreshLiveStatuses()}
            onAddChannel={handleAddChannel}
            onRemoveChannel={handleRemoveChannel}
            onTogglePin={handleTogglePin}
            onReorderChannels={handleReorderChannels}
            onChangeChannelSortMode={handleChangeChannelSortMode}
            onRenameChannel={handleRenameChannel}
            onAddGroup={handleAddGroup}
            onRemoveGroup={handleRemoveGroup}
            onRenameGroup={handleRenameGroup}
            onRestoreDefaultGroups={handleRestoreDefaultGroups}
            onOpenChannel={openChannelSmart}
            onLoginPlatform={handleLoginPlatform}
            onOpenWatchStats={() => {
              setLoginModalOpen(false);
              setUpdateModalOpen(false);
              setCastModalOpen(false);
              setWatchStatsModalOpen(true);
            }}
            onOpenLoginModal={() => {
              setWatchStatsModalOpen(false);
              setCastModalOpen(false);
              setLoginModalOpen(true);
            }}
          />
        </div>

        <SplitGrid
          settings={settings}
          stageMainSlotIndex={stageMainSlotIndex}
          stageDockOrder={stageDockOrder}
          onPromoteStageMain={handlePromoteStageMain}
          bossHidden={bossHidden}
          authStatus={authStatus}
          reloadEpochs={reloadEpochs}
          slotReloadTicks={slotReloadTicks}
          channelOptions={channelOptions}
          activeSlotIndex={activeSlotIndex}
          maximizedSlotIndex={maximizedSlotIndex}
          fullscreenSlotIndex={fullscreenSlotIndex}
          miniSlotIndex={miniState.active ? miniState.slotIndex : null}
          miniAlwaysOnTop={miniState.alwaysOnTop}
          miniAudioOverride={miniAudioOverride}
          onEnterMiniMode={(slot) => void handleEnterMiniMode(slot)}
          onExitMiniMode={() => void handleExitMiniMode()}
          onToggleMiniAlwaysOnTop={() => void handleToggleMiniAlwaysOnTop()}
          onSwitchMiniSlot={(slot) => void handleSwitchMiniSlot(slot)}
          onMiniToggleMute={handleMiniToggleMute}
          onMiniChangeVolume={handleMiniChangeVolume}
          webviewPreloadPath={webviewPreloadPath}
          onSelectPane={setActiveSlotIndex}
          onToggleMaximize={handleToggleMaximize}
          onToggleFullscreen={handleToggleFullscreen}
          onWebviewHtmlFullscreenChange={handleWebviewHtmlFullscreenChange}
          onDetectedCategory={handleRoomMeta}
          onBookmarkFromPane={handleBookmarkFromPane}
          getPaneNavigationGeneration={getPaneNavigationGeneration}
          onChangeSplitRatios={handleChangeSplitRatios}
          onLoadUrlInPane={loadUrlInPane}
          onLoadChannelInPane={loadChannelInPane}
          onSelectChannelId={handleSelectChannelById}
          onToggleMute={handleToggleMute}
          onToggleSolo={handleToggleSolo}
          onToggleMode={handleToggleMode}
          onUpdateTitle={handleUpdateTitle}
          onUpdatePanePrefs={handleUpdatePanePrefs}
          onChangeRoomPlaybackDelay={handleChangeRoomPlaybackDelay}
          onClearPane={handleClearPane}
          onSwapPanes={handleSwapPanes}
          onLoginPlatform={handleLoginPlatform}
          onChangeDanmakuArea={handleChangeDanmakuArea}
          onChangeDanmakuOpacity={handleChangeDanmakuOpacity}
          onChangeDanmakuFontSize={handleChangeDanmakuFontSize}
          onChangeDanmakuSpeed={handleChangeDanmakuSpeed}
          onChangeDanmakuMode={handleChangeDanmakuMode}
          onChangeDanmakuBlockKeywords={handleChangeDanmakuBlockKeywords}
          onChangeDanmakuShowSuperChat={handleChangeDanmakuShowSuperChat}
          castTargetSlotIndex={castStatus?.listening ? castStatus.targetSlotIndex : null}
          castSuspendedSlotIndex={
            castStatus?.localSuspendActive ? castStatus.targetSlotIndex : null
          }
          castTvDeviceLabel={castStatus?.activeTvDevice?.deviceHint}
          castTvMetricsText={castTvMetricsText}
          onOpenCastModal={handleOpenCastModal}
          onResumeLocalFromCast={handleResumeLocalFromCast}
          onStopAllCasting={() => void handleStopAllCasting()}
        />
      </div>

      {loginModalOpen && (
        <LoginModal
          bossKeyShortcut={settings.bossKeyShortcut}
          authStatus={authStatus}
          channels={channels}
          customGroups={settings.customGroups ?? []}
          updateInfo={updateInfo}
          checkingUpdate={checkingUpdate}
          onCheckUpdate={handleCheckUpdate}
          onOpenUpdateModal={() => {
            setLoginModalOpen(false);
            setUpdateModalOpen(true);
          }}
          onClose={() => setLoginModalOpen(false)}
          onUpdateBossKey={handleUpdateBossKey}
          sidebarShortcut={settings.sidebarShortcut}
          onUpdateSidebarShortcut={handleUpdateSidebarShortcut}
          onRefreshAuth={handleRefreshAuth}
          onClearPlatformCookies={handleClearPlatformCookies}
          onReloadAllPanes={handleReloadAllPanes}
          onImportChannels={handleImportChannels}
        />
      )}

      {recordingStorageNotice && (
        <ConfirmDialog
          title="录制目录提示"
          description={recordingStorageNotice}
          confirmText="知道了"
          cancelText="关闭"
          onConfirm={() => setRecordingStorageNotice(null)}
          onCancel={() => setRecordingStorageNotice(null)}
        />
      )}

      {recordingSwitchConfirm && (
        <ConfirmDialog
          title="该分屏正在录制"
          description="换台会停止当前录制并保存已录内容。确定要停止并换台吗？"
          confirmText="停止录制并换台"
          cancelText="继续录制"
          danger
          onConfirm={() => {
            recordingSwitchConfirm.resolve(true);
            setRecordingSwitchConfirm(null);
          }}
          onCancel={() => {
            recordingSwitchConfirm.resolve(false);
            setRecordingSwitchConfirm(null);
          }}
        />
      )}

      {watchStatsModalOpen && (
        <WatchStatsModal
          channels={channels}
          customGroups={settings.customGroups ?? []}
          hiddenDefaultGroups={settings.hiddenDefaultGroups ?? []}
          liveStatuses={liveStatuses}
          onClose={() => setWatchStatsModalOpen(false)}
          onOpenChannel={openChannelSmart}
          onOpenUnbookmarkedStreamer={openUnbookmarkedStreamerSmart}
          onBookmarkStreamer={(ch) => handleAddChannel(ch, false)}
        />
      )}

      {!castModalOpen && (castStatus?.pendingPairings.length ?? 0) > 0 && (
        <div className="cast-floating-pairing-banner" role="status">
          <Tv size={18} style={{ color: 'var(--accent-text)', flexShrink: 0 }} />
          <div className="cast-floating-pairing-text">
            <strong>
              {castStatus!.pendingPairings[0].role === 'tv' ? '电视大屏请求接入'
                : castStatus!.pendingPairings[0].role === 'pad' ? '平板端请求配对' : '手机遥控器请求接入'} ·
              配对码 {castStatus!.pendingPairings[0].code}
            </strong>
            <span>
              {castStatus!.pendingPairings[0].deviceHint} ({castStatus!.pendingPairings[0].ip})
            </span>
          </div>
          <button
            type="button"
            className="primary-btn"
            onClick={() =>
              void handleRespondCastPairing(castStatus!.pendingPairings[0].requestId, true)
            }
          >
            <ShieldCheck size={13} />
            <span>允许</span>
          </button>
          <button type="button" className="icon-btn" onClick={handleOpenCastModal}>
            <span>查看</span>
          </button>
        </div>
      )}

      {castModalOpen && (
        <CastModal
          status={castStatus}
          panes={settings.panes}
          bossKeyShortcut={settings.bossKeyShortcut}
          onClose={() => setCastModalOpen(false)}
          onUpdateConfig={handleUpdateCastConfig}
          onRefreshRemoteQr={handleRefreshRemoteQr}
          onRefreshPadQr={handleRefreshPadQr}
          onRespondPairing={handleRespondCastPairing}
          onRevokeDevice={handleRevokeCastDevice}
          onStopAll={handleStopAllCasting}
        />
      )}

      {miniNotice && (
        <div className="mini-notice-toast" role="status">
          {miniNotice}
        </div>
      )}

      {!isMac && updateModalOpen && updateInfo && (
        <UpdateModal
          updateInfo={updateInfo}
          checking={checkingUpdate}
          onClose={() => setUpdateModalOpen(false)}
          onRecheck={async () => {
            await handleCheckUpdate();
          }}
          onIgnoreVersion={handleIgnoreUpdateVersion}
        />
      )}
    </div>
  );
}
