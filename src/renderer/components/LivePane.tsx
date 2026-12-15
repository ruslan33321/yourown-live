import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpLeft,
  Clock3,
  ExternalLink,
  Globe,
  GripVertical,
  Headphones,
  KeyRound,
  Maximize2,
  Minimize2,
  Monitor,
  MonitorPlay,
  PictureInPicture2,
  Plus,
  PowerOff,
  RefreshCw,
  SlidersHorizontal,
  Circle,
  Smartphone,
  Square,
  Tv,
  Volume2,
  VolumeX,
  X,
  Zap,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  PLATFORM_LIST,
  PLATFORMS,
  QUICK_WEB_PRESETS,
  createUniqueChannelId,
  detectPlatformFromUrl,
  formatWebUrlLabel,
  getChannelPlatformMeta,
  isLivePlatform,
  normalizeWebUrl,
  parseLiveInput,
  supportsDirectDanmaku,
} from '../../shared/platforms';
import type {
  AuthStatusMap,
  Channel,
  ChannelPlatform,
  ChannelQuickOption,
  DanmakuArea,
  DanmakuMode,
  DanmakuStatusEvent,
  DirectStreamResult,
  LibraryOperationResult,
  PaneRecordSettings,
  PaneSlot,
  PaneViewMode,
  PlatformId,
  StreamOptionsInfo,
  VideoFitMode,
  WebUserAgentMode,
  WebviewPurifyConfig,
} from '../../shared/types';
import type { WebviewElement } from '../env';
import { matchesPanePlayback, matchesWebviewBookmarkTarget } from '../../shared/pane-navigation';
import { getClientFlvCodecCapabilities, supportsMseHevc } from '../codec-probe';
import { getStreamerWatchKey, resolveTrackedLiveTarget } from '../../shared/watch-stats';
import {
  getRoomPlaybackDelaySeconds,
  MAX_ROOM_PLAYBACK_DELAY_SECONDS,
  type RoomPlaybackDelayUpdate,
} from '../../shared/room-playback-delay';
import { watchStatsTracker } from '../watch-stats-tracker';
import { DirectPlayer } from './DirectPlayer';
import { MiniWindowControls, type MiniSwitchablePaneItem } from './MiniWindowControls';

// Singleton O(1) danmaku status dispatcher (1 IPC listener total across all 4 panes)
const slotStatusListeners = new Map<number, (ev: DanmakuStatusEvent) => void>();
let sharedStatusUnsub: (() => void) | null = null;

function subscribeSlotDanmakuStatus(
  slotIndex: number,
  listener: (ev: DanmakuStatusEvent) => void
): () => void {
  slotStatusListeners.set(slotIndex, listener);
  if (!sharedStatusUnsub && typeof window.livehub?.onDanmakuStatus === 'function') {
    sharedStatusUnsub = window.livehub.onDanmakuStatus((ev) => {
      slotStatusListeners.get(ev.slotIndex)?.(ev);
    });
  }
  return () => {
    if (slotStatusListeners.get(slotIndex) === listener) {
      slotStatusListeners.delete(slotIndex);
    }
    if (slotStatusListeners.size === 0 && sharedStatusUnsub) {
      sharedStatusUnsub();
      sharedStatusUnsub = null;
    }
  };
}

const WEB_DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Edg/136.0.0.0';

const WEB_MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1';

// React 19 drops boolean `allowpopups={true}` on Electron <webview> (not a standard HTML boolean attr),
// which silently blocks all `target="_blank"` & `window.open()` clicks (like Bilibili video cards).
// Passing string `'true'` ensures the DOM attribute is emitted before Chromium attaches the guest view.
const WEBVIEW_ALLOW_POPUPS = { allowpopups: 'true' } as unknown as { allowpopups: boolean };

const FREE_WEB_POLISH_CSS = `
  ::-webkit-scrollbar { width: 7px; height: 7px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: rgba(128, 128, 128, 0.36); border-radius: 99px; }
  ::-webkit-scrollbar-thumb:hover { background: rgba(128, 128, 128, 0.56); }
`;

// Lightweight, non-intrusive HD preference helper for Douyin / Bilibili video web pages:
// scopes strictly to the currently active visible video player, wakes lazy clarity menus if needed,
// and upgrades default blurry "智能 / 540P / 720P" to the highest free unlocked tier (e.g. 1080P)
// once per session while skipping VIP/login-locked tiers and never fighting manual user changes.
const FREE_WEB_HD_SCRIPT = `(() => {
  try {
    const host = (location.hostname || '').toLowerCase();
    const scoreLabel = (txt) => {
      if (!txt) return -1;
      if (/vip|会员|大会员|登录|专享|限免|付费|扫码/i.test(txt)) return -1;
      if (/4k|2160/i.test(txt)) return 500;
      if (/2k|1440/i.test(txt)) return 400;
      if (/1080.*60|60.*1080/i.test(txt)) return 350;
      if (/1080|原画|蓝光/i.test(txt)) return 300;
      if (/720.*60|60.*720/i.test(txt)) return 220;
      if (/720|超清/i.test(txt)) return 200;
      if (/高清/i.test(txt)) return 150;
      if (/540|480|360|标清|流畅|极速|智能|自动/i.test(txt)) return 50;
      return -1;
    };

    const pickBestUnlocked = (items, minScore) => {
      let bestEl = null;
      let bestScore = minScore;
      for (const item of items) {
        const cls = String(item.className || '').toLowerCase();
        if (cls.includes('disabled') || cls.includes('lock') || cls.includes('vip') || cls.includes('login')) continue;
        if (item.querySelector && item.querySelector('.bpx-player-ctrl-quality-badge-bigvip, .bpx-player-ctrl-quality-badge-login')) continue;
        const txt = (item.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!txt || txt.length > 24) continue;
        const sc = scoreLabel(txt);
        if (sc > bestScore) {
          bestScore = sc;
          bestEl = item;
        }
      }
      return bestEl && bestScore >= 200 ? bestEl : null;
    };

    if (host.includes('douyin.com') && !host.startsWith('live.')) {
      if (window.__livehubDouyinBoostUntil && Date.now() < window.__livehubDouyinBoostUntil) return;
      const activeVideo = Array.from(document.querySelectorAll('video'))
        .find((v) => !v.paused && v.readyState >= 2 && v.offsetParent !== null);
      const activeScope =
        document.querySelector('[data-e2e="feed-active-video"]') ||
        activeVideo?.closest('.xgplayer, [data-e2e="feed-video"], [class*="player"]') ||
        document;
      const clarityRoot =
        activeScope.querySelector('.xgplayer-clarity, .xgplayer-definition, [data-e2e="video-player-clarity"], .gear') ||
        document.querySelector('[data-e2e="feed-active-video"] .gear');
      if (!clarityRoot) return;
      // Build a quality-invariant video identity so switching 720P -> 1080P/4K (which swaps currentSrc
      // and fires media-started-playing) never re-opens the clarity menu on the same video
      const feedId =
        activeScope.getAttribute?.('data-aweme-id') ||
        activeScope.getAttribute?.('data-vid') ||
        activeScope.querySelector?.('[data-aweme-id]')?.getAttribute?.('data-aweme-id') ||
        '';
      const descSnippet = (
        activeScope.querySelector?.('[data-e2e="video-desc"], [class*="video-info"], [class*="title"]')?.textContent ||
        ''
      )
        .replace(/\\s+/g, ' ')
        .trim()
        .slice(0, 40);
      const videoKey =
        feedId ||
        (descSnippet ? location.pathname + '|' + descSnippet : '') ||
        activeVideo?.currentSrc ||
        activeVideo?.src ||
        location.pathname;
      if (clarityRoot.__livehubCheckedKey === videoKey || window.__livehubDouyinHdKey === videoKey) return;
      const btnText = (clarityRoot.querySelector('.btn, .gear-btn, span')?.textContent || '').trim();
      const curScore = scoreLabel(btnText);
      // Only early-exit at 500 (4K/2160p) so default 1080P (300) can still upgrade to 1080P60 (350) / 2K (400) / 4K (500)
      if (curScore >= 500) {
        clarityRoot.__livehubCheckedKey = videoKey;
        window.__livehubDouyinHdKey = videoKey;
        return;
      }
      const tryPick = () => {
        const items = Array.from(clarityRoot.querySelectorAll('.item, li, [role="menuitem"], .virtual > div')).filter(
          (el) => scoreLabel((el.textContent || '').replace(/\\s+/g, ' ').trim()) > 0
        );
        if (items.length === 0) return false;
        const bestEl = pickBestUnlocked(items, Math.max(curScore, 100));
        // Always mark checked once real clarity items were inspected — even when 1080P is the video's max —
        // so 1080P-max videos never repeatedly pop open the clarity menu!
        clarityRoot.__livehubCheckedKey = videoKey;
        window.__livehubDouyinHdKey = videoKey;
        if (bestEl) {
          window.__livehubDouyinBoostUntil = Date.now() + 2200;
          bestEl.click();
        }
        return true;
      };
      if (!tryPick()) {
        clarityRoot.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        clarityRoot.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        setTimeout(() => {
          if (!tryPick()) {
            clarityRoot.__livehubCheckedKey = videoKey;
            window.__livehubDouyinHdKey = videoKey;
          }
          clarityRoot.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
        }, 160);
      }
    } else if (host.includes('bilibili.com') && location.pathname.startsWith('/video/')) {
      const key = location.pathname + location.search;
      if (window.__livehubBiliHdPath === key) return;
      const curEl = document.querySelector('.bpx-player-ctrl-quality-result');
      const curScore = scoreLabel((curEl?.textContent || '').trim());
      if (curScore >= 500) {
        window.__livehubBiliHdPath = key;
        return;
      }
      const items = Array.from(document.querySelectorAll('.bpx-player-ctrl-quality-menu-item'));
      if (items.length === 0) return;
      const bestEl = pickBestUnlocked(items, Math.max(curScore, 100));
      window.__livehubBiliHdPath = key;
      if (bestEl) {
        bestEl.click();
      }
    }
  } catch {}
})();`;

function adaptUrlForUaMode(
  rawUrl: string,
  targetMode: WebUserAgentMode,
  fallbackUrl?: string | null
): string {
  if (!rawUrl) return fallbackUrl || '';
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (targetMode === 'desktop') {
      if (host === 'm.bilibili.com') {
        parsed.hostname = 'www.bilibili.com';
        return parsed.toString();
      }
      if (host === 'm.weibo.cn' || host === 'm.weibo.com') {
        parsed.hostname = 'weibo.com';
        return parsed.toString();
      }
      if (host === 'm.douyin.com' || host === 'iesdouyin.com') {
        parsed.hostname = 'www.douyin.com';
        return parsed.toString();
      }
      if (host === 'm.xiaohongshu.com') {
        parsed.hostname = 'www.xiaohongshu.com';
        return parsed.toString();
      }
      if (host === 'm.zhihu.com') {
        parsed.hostname = 'www.zhihu.com';
        return parsed.toString();
      }
      if (host === 'm.hupu.com') {
        parsed.hostname = 'www.hupu.com';
        return parsed.toString();
      }
      if (host === 'm.youtube.com') {
        parsed.hostname = 'www.youtube.com';
        return parsed.toString();
      }
      if (host.startsWith('m.') && fallbackUrl) {
        try {
          const fb = new URL(fallbackUrl);
          const fbHost = fb.hostname.toLowerCase();
          const bareMobile = host.slice(2);
          if (fbHost === bareMobile || fbHost === `www.${bareMobile}`) {
            parsed.hostname = fb.hostname;
            return parsed.toString();
          }
        } catch {
          // Ignore malformed fallback URL
        }
      }
    } else {
      if ((host === 'weibo.com' || host === 'www.weibo.com') && (parsed.pathname === '/' || parsed.pathname === '')) {
        parsed.hostname = 'm.weibo.cn';
        return parsed.toString();
      }
      if (host === 'www.bilibili.com' && (parsed.pathname === '/' || parsed.pathname === '')) {
        parsed.hostname = 'm.bilibili.com';
        return parsed.toString();
      }
    }
  } catch {
    // Keep rawUrl
  }
  return rawUrl;
}

export interface PaneRoomBinding {
  slotIndex: number;
  navigationGeneration: number;
  channelId: string;
  expectedUrl: string;
  platform: PlatformId;
  roomId: string;
}

export type BookmarkFromPane = (
  channel: Channel, slotIndex: number, canBind: () => boolean
) => Promise<Pick<LibraryOperationResult, 'ok' | 'persisted' | 'error'>>;

interface LivePaneProps {
  pane: PaneSlot;
  stageRole?: 'main' | 'dock';
  stageDockColumn?: number;
  onPromoteStageMain?: (slotIndex: number) => void;
  isActive: boolean;
  isSolo: boolean;
  isMaximized: boolean;
  canMaximize: boolean;
  isHiddenByMaximize: boolean;
  isMiniTarget?: boolean;
  isHiddenByMini?: boolean;
  miniAlwaysOnTop?: boolean;
  miniVolumeOverride?: number | null;
  miniSwitchablePanes?: ReadonlyArray<MiniSwitchablePaneItem>;
  onEnterMiniMode?: (slotIndex: number) => void;
  onExitMiniMode?: () => void;
  onToggleMiniAlwaysOnTop?: () => void;
  onSwitchMiniSlot?: (slotIndex: number) => void;
  onMiniToggleMute?: () => void;
  onMiniChangeVolume?: (volume: number) => void;
  isObscured?: boolean;
  /** 该分屏在当前布局下的可视矩形；null 表示不可见（保持挂载但隐藏并停流）。 */

  bossHidden?: boolean;
  isPlayerFullscreen: boolean;
  effectiveMuted: boolean;
  isPlatformLoggedIn: boolean;
  platformReloadEpoch: number;
  authStatus: AuthStatusMap;
  reloadEpochs: Record<PlatformId, number>;
  slotReloadTick: number;
  channelOptions: ReadonlyArray<ChannelQuickOption>;
  webviewPreloadPath: string;
  autoHighestQuality: boolean;
  hideGiftEffects: boolean;
  volumeNormalize?: boolean;
  danmakuEnabled: boolean;
  danmakuArea: DanmakuArea;
  danmakuOpacity: number;
  danmakuFontSize: number;
  danmakuSpeed: number;
  danmakuMode: DanmakuMode;
  danmakuBlockKeywords: string[];
  danmakuShowSuperChat: boolean;
  onChangeDanmakuArea: (area: DanmakuArea) => void;
  onChangeDanmakuOpacity: (opacity: number) => void;
  onChangeDanmakuFontSize: (size: number) => void;
  onChangeDanmakuSpeed: (speed: number) => void;
  onChangeDanmakuMode: (mode: DanmakuMode) => void;
  onChangeDanmakuBlockKeywords: (keywords: string[]) => void;
  onChangeDanmakuShowSuperChat: (show: boolean) => void;
  /**
   * Recording settings for this pane.
   *
   * Required, not optional: as an optional prop these were silently dropped
   * when SplitGrid was rewritten during an upstream merge, and quality
   * pinning plus the disk threshold stopped working with a clean typecheck.
   */
  recordSettings: PaneRecordSettings;
  roomPlaybackDelays?: Record<string, number>;
  onChangeRoomPlaybackDelay: (update: RoomPlaybackDelayUpdate) => void;
  onUpdatePanePrefs: (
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
  ) => void;
  onToggleMaximize: (slotIndex: number) => void;
  onToggleFullscreen: (slotIndex: number) => void;
  onWebviewHtmlFullscreenChange: (slotIndex: number, entering: boolean) => void;
  onDetectedCategory?: (binding: PaneRoomBinding, result: DirectStreamResult) => void;
  onBookmarkFromPane?: BookmarkFromPane;
  getPaneNavigationGeneration: (slotIndex: number) => number;
  onSelectPane: (slotIndex: number) => void;
  onLoadUrlInPane: (
    slotIndex: number,
    url: string,
    title?: string,
    channelId?: string | null,
    explicitPlatform?: ChannelPlatform | null,
    modeOverride?: PaneViewMode
  ) => void;
  onLoadChannelInPane: (slotIndex: number, channel: Channel) => void;
  onSelectChannelId: (slotIndex: number, channelId: string) => void;
  onToggleMute: (slotIndex: number) => void;
  onToggleSolo: (slotIndex: number) => void;
  onToggleMode: (slotIndex: number, mode: PaneViewMode) => void;
  onUpdateTitle: (slotIndex: number, title: string) => void;
  onClearPane: (slotIndex: number) => void;
  onSwapPanes: (fromSlot: number, toSlot: number) => void;
  onLoginPlatform: (platform: PlatformId) => void;
  /** 网格里的视觉顺序：换位只改这个数，DOM 顺序与 webview 节点一律不动。 */
  gridOrder?: number;
  /** 正在被拖拽换位时，指针悬停在这个面板上。 */
  isDropTarget?: boolean;
  isCastTarget?: boolean;
  isCastSuspended?: boolean;
  castDeviceLabel?: string;
  castMetricsText?: string;
  onOpenCastModal?: () => void;
  onResumeLocalFromCast?: () => void;
  onStopAllCasting?: () => void;
}

export const LivePane = memo(function LivePane({
  pane,
  stageRole,
  stageDockColumn,
  onPromoteStageMain,
  isActive,
  isSolo,
  isMaximized,
  canMaximize,
  isHiddenByMaximize,
  isMiniTarget = false,
  isHiddenByMini = false,
  miniAlwaysOnTop = true,
  miniVolumeOverride = null,
  miniSwitchablePanes,
  onEnterMiniMode,
  onExitMiniMode,
  onToggleMiniAlwaysOnTop,
  onSwitchMiniSlot,
  onMiniToggleMute,
  onMiniChangeVolume,
  isObscured = false,
  bossHidden = false,
  isPlayerFullscreen,
  effectiveMuted,
  isPlatformLoggedIn,
  platformReloadEpoch,
  authStatus,
  reloadEpochs,
  slotReloadTick,
  channelOptions,
  webviewPreloadPath,
  autoHighestQuality,
  hideGiftEffects,
  volumeNormalize = false,
  danmakuEnabled,
  danmakuArea,
  danmakuOpacity,
  danmakuFontSize,
  danmakuSpeed,
  danmakuMode,
  danmakuBlockKeywords,
  danmakuShowSuperChat,
  onChangeDanmakuArea,
  onChangeDanmakuOpacity,
  onChangeDanmakuFontSize,
  onChangeDanmakuSpeed,
  onChangeDanmakuMode,
  onChangeDanmakuBlockKeywords,
  onChangeDanmakuShowSuperChat,
  recordSettings,
  onUpdatePanePrefs,
  roomPlaybackDelays,
  onChangeRoomPlaybackDelay,
  onToggleMaximize,
  onToggleFullscreen,
  onWebviewHtmlFullscreenChange,
  onDetectedCategory,
  onBookmarkFromPane,
  getPaneNavigationGeneration,
  onSelectPane,
  onLoadUrlInPane,
  onLoadChannelInPane,
  onSelectChannelId,
  onToggleMute,
  onToggleSolo,
  onToggleMode,
  onUpdateTitle,
  onClearPane,
  onSwapPanes,
  gridOrder,
  isDropTarget = false,
  onLoginPlatform,
  isCastTarget = false,
  isCastSuspended = false,
  castDeviceLabel,
  castMetricsText,
  onOpenCastModal,
  onResumeLocalFromCast,
  onStopAllCasting,
}: LivePaneProps) {
  const paneWrapperRef = useRef<HTMLDivElement | null>(null);
  const webviewRef = useRef<WebviewElement | null>(null);
  const [paneWidth, setPaneWidth] = useState(0);
  const [domReady, setDomReady] = useState(false);
  const [isLoading, setIsLoading] = useState(Boolean(pane.url));
  const [mountReady, setMountReady] = useState(pane.slotIndex === 0);
  const [dragOver, setDragOver] = useState(false);
  const [quickInput, setQuickInput] = useState('');
  const [quickPendingRoomId, setQuickPendingRoomId] = useState<string | null>(null);
  const [quickResolving, setQuickResolving] = useState(false);
  const [quickError, setQuickError] = useState<string | null>(null);
  const [webUaResume, setWebUaResume] = useState<{ baseUrl: string; targetUrl: string } | null>(null);
  const [webCurrentUrl, setWebCurrentUrl] = useState(pane.url || '');
  const [webAddressInput, setWebAddressInput] = useState(pane.url || '');
  const [webAddressFocused, setWebAddressFocused] = useState(false);
  const [webCanGoBack, setWebCanGoBack] = useState(false);
  const [webCanGoForward, setWebCanGoForward] = useState(false);
  const [webLoadError, setWebLoadError] = useState<{ code: number; desc: string; url: string } | null>(null);
  const webAddressFocusedRef = useRef(false);
  webAddressFocusedRef.current = webAddressFocused;
  const lastAppliedZoomRef = useRef<number | null>(null);
  const [streamOptions, setStreamOptions] = useState<StreamOptionsInfo>({
    qualities: [],
    lines: [],
  });
  const [probing, setProbing] = useState(false);
  const [paneHint, setPaneHint] = useState<string | null>(null);
  const [recording, setRecording] = useState<{
    active: boolean;
    startedAt: number;
    stopped: boolean;
  }>({ active: false, startedAt: 0, stopped: false });
  const [recordElapsedMs, setRecordElapsedMs] = useState(0);
  const [directStream, setDirectStream] = useState<DirectStreamResult | null>(null);
  const [directReloadTick, setDirectReloadTick] = useState(0);
  const [directStreamSeq, setDirectStreamSeq] = useState(0);
  const [fallbackResetSeq, setFallbackResetSeq] = useState(0);
  const fallbackQualityIdRef = useRef<string | null>(null);
  const silentReconnectRef = useRef(false);
  const [directStats, setDirectStats] = useState<{
    protocol: 'FLV' | 'HLS';
    latencySec: number | null;
    resolution?: string;
  } | null>(null);
  const [directPlayError, setDirectPlayError] = useState<string | null>(null);
  const [danmakuStatus, setDanmakuStatus] = useState<DanmakuStatusEvent | null>(null);
  const [hiddenSuspended, setHiddenSuspended] = useState(false);
  const hiddenSuspendedRef = useRef(false);
  const autoRetryCountRef = useRef(0);
  const recentFailTimestampsRef = useRef<number[]>([]);
  const triedLinesRef = useRef<Set<string>>(new Set());
  const stableLineIdRef = useRef<string | null>(null);
  const playingSinceRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const pendingQualityRef = useRef<{ id: string; label: string } | null>(null);
  const onUpdateTitleRef = useRef(onUpdateTitle);
  onUpdateTitleRef.current = onUpdateTitle;
  const onDetectedCategoryRef = useRef(onDetectedCategory);
  onDetectedCategoryRef.current = onDetectedCategory;
  const onWebviewHtmlFullscreenChangeRef = useRef(onWebviewHtmlFullscreenChange);
  onWebviewHtmlFullscreenChangeRef.current = onWebviewHtmlFullscreenChange;
  const lastEpochRef = useRef(platformReloadEpoch);
  const lastSlotReloadRef = useRef(slotReloadTick);
  const isMediaActivelyPlayingRef = useRef(false);
  const liveGuestUrlRef = useRef(pane.url || '');
  const guestNavigationRef = useRef(0);
  const liveGuestTitleRef = useRef('');
  const [guestLiveRoom, setGuestLiveRoom] = useState<{
    platform: PlatformId;
    roomId: string;
    url: string;
  } | null>(null);
  const [bookmarkingRoom, setBookmarkingRoom] = useState(false);
  const directHeartbeatWatchdogRef = useRef<number | null>(null);
  const syncWatchTrackerRef = useRef<() => void>(() => {});

  const directQualityId = pane.preferredQualityId;
  const directLineId = pane.preferredLineId;
  const supportsHevc = useMemo(() => supportsMseHevc(), []);
  const localDanmakuOn = pane.danmakuEnabled ?? danmakuEnabled;
  const purifyConfigRef = useRef<WebviewPurifyConfig>({
    mode: pane.mode,
    autoHighestQuality,
    hideGiftEffects,
    danmakuEnabled: localDanmakuOn,
  });
  purifyConfigRef.current = {
    mode: pane.mode,
    autoHighestQuality,
    hideGiftEffects,
    danmakuEnabled: localDanmakuOn,
  };
  const paneVolume = isMiniTarget && typeof miniVolumeOverride === 'number' ? miniVolumeOverride : (pane.volume ?? 1);
  const paneFitMode: VideoFitMode = pane.fitMode ?? 'contain';
  const webUaMode: WebUserAgentMode = pane.webUserAgentMode ?? 'desktop';
  const webZoomSetting = pane.webZoom ?? 'auto';
  const isWebPane = Boolean(pane.url && pane.platform === 'web');
  const compactDock = stageRole === 'dock' && !isMaximized && !isPlayerFullscreen && !isMiniTarget;
  const isDockInteractiveSwitch = compactDock && Boolean(pane.url);

  const platformMeta = pane.platform ? getChannelPlatformMeta(pane.platform) : null;

  const parsedTarget = useMemo(() => {
    if (!pane.url || isWebPane) return null;
    const parsed = parseLiveInput(pane.url, pane.platform ?? undefined);
    return parsed.ok && isLivePlatform(parsed.platform)
      ? { platform: parsed.platform, roomId: parsed.roomId }
      : null;
  }, [pane.url, pane.platform, isWebPane]);

  const useDirectStream = Boolean(
    pane.url &&
      !isWebPane &&
      pane.mode === 'pure' &&
      parsedTarget &&
      parsedTarget.roomId !== 'home' &&
      !(parsedTarget.platform !== 'xiaohongshu' && pane.url.includes('/user/')) &&
      typeof window !== 'undefined' &&
      typeof window.livehub?.resolveStream === 'function'
  );
  const requestedDelayKey = useDirectStream && parsedTarget
    ? getStreamerWatchKey(parsedTarget.platform, parsedTarget.roomId)
    : null;
  const directRoomMatches = directStream?.platform === parsedTarget?.platform &&
    directStream?.roomId === parsedTarget?.roomId;
  const roomDelayKey = requestedDelayKey && parsedTarget && directRoomMatches && directStream?.canonicalRoomId
    ? getStreamerWatchKey(parsedTarget.platform, directStream.canonicalRoomId)
    : requestedDelayKey;
  const delayAliasKey = requestedDelayKey && requestedDelayKey !== roomDelayKey ? requestedDelayKey : undefined;
  const aliasDelay = delayAliasKey ? roomPlaybackDelays?.[delayAliasKey] : undefined;
  const playbackDelaySeconds = getRoomPlaybackDelaySeconds(
    roomDelayKey ? roomPlaybackDelays?.[roomDelayKey] ?? aliasDelay : undefined
  );
  useEffect(() => {
    if (roomDelayKey && delayAliasKey && aliasDelay !== undefined) {
      onChangeRoomPlaybackDelay({ roomKey: roomDelayKey, aliasKey: delayAliasKey });
    }
  }, [roomDelayKey, delayAliasKey, aliasDelay, onChangeRoomPlaybackDelay]);

  const [delayEditorRoom, setDelayEditorRoom] = useState<string | null>(null);
  const delayButtonRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    setDelayEditorRoom(null);
  }, [requestedDelayKey]);

  useEffect(() => {
    if (!isActive || !requestedDelayKey) return;
    const openDelayEditor = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.isComposing ||
        e.key.toLowerCase() !== 'd' || !delayButtonRef.current?.getClientRects().length) return;
      const target = e.target;
      if ((target instanceof HTMLElement &&
        target.closest('input, textarea, select, [contenteditable="true"]')) ||
        document.querySelector('.modal-backdrop, [role="dialog"]')) return;
      e.preventDefault();
      setDelayEditorRoom(requestedDelayKey);
    };
    window.addEventListener('keydown', openDelayEditor);
    return () => window.removeEventListener('keydown', openDelayEditor);
  }, [isActive, requestedDelayKey]);

  const paneBinding = useMemo(() => ({
    slotIndex: pane.slotIndex,
    url: pane.url,
    channelId: pane.channelId,
    platform: pane.platform,
    mode: pane.mode,
  }), [pane.slotIndex, pane.url, pane.channelId, pane.platform, pane.mode]);
  const paneBindingRef = useRef(paneBinding);
  useLayoutEffect(() => {
    paneBindingRef.current = paneBinding;
  }, [paneBinding]);
  const directStreamRef = useRef(directStream);
  directStreamRef.current = directStream;
  const lastDirectTargetKeyRef = useRef<string | null>(null);

  const webCookiePlatform = useMemo(() => {
    if (!isWebPane) return null;
    return detectPlatformFromUrl(webCurrentUrl || pane.url || '');
  }, [isWebPane, webCurrentUrl, pane.url]);

  const effectivePlatformLoggedIn = isWebPane
    ? webCookiePlatform
      ? Boolean(authStatus[webCookiePlatform]?.loggedIn)
      : true
    : isPlatformLoggedIn;

  const effectivePlatformReloadEpoch = isWebPane
    ? webCookiePlatform
      ? reloadEpochs[webCookiePlatform] ?? 0
      : 0
    : platformReloadEpoch;

  const effectiveWebZoom = useMemo(() => {
    if (!isWebPane) return 1;
    if (typeof webZoomSetting === 'number' && Number.isFinite(webZoomSetting)) {
      return Math.max(0.35, Math.min(1.5, Math.round(webZoomSetting * 20) / 20));
    }
    const w = paneWidth;
    if (w <= 0) return 1;
    if (webUaMode === 'mobile') {
      if (w >= 390) return 1;
      return Math.max(0.65, Math.round((w / 390) * 20) / 20);
    }
    // Balance layout fit and text/video crispness:
    // - Fluid sites (Douyin 720px, Xiaohongshu 780px) stay at 100% native pixels in typical split panes.
    // - Wide fixed desktop sites (Bilibili / Weibo) target 980px with a 65% readability floor so Chinese
    //   text never shrinks to blurry 5-7px (users can still manually zoom down to 35% or switch to Mobile).
    const activeUrl = (
      webCurrentUrl && /^https?:/i.test(webCurrentUrl) ? webCurrentUrl : pane.url || ''
    ).toLowerCase();
    const isDouyinMainSite =
      activeUrl.includes('douyin.com') && !activeUrl.includes('live.douyin.com');
    const isXhsSite = activeUrl.includes('xiaohongshu.com');
    const desktopTargetW = isDouyinMainSite ? 720 : isXhsSite ? 780 : 980;
    if (w >= desktopTargetW) return 1;
    return Math.max(0.65, Math.min(1, Math.round((w / desktopTargetW) * 20) / 20));
  }, [isWebPane, webZoomSetting, webUaMode, paneWidth, webCurrentUrl, pane.url]);

  const effectiveWebZoomRef = useRef(effectiveWebZoom);
  effectiveWebZoomRef.current = effectiveWebZoom;
  const effectiveMutedRef = useRef(effectiveMuted);
  effectiveMutedRef.current = effectiveMuted;
  const autoHighestQualityRef = useRef(autoHighestQuality);
  autoHighestQualityRef.current = autoHighestQuality;

  const stopMediaWatchTracking = useCallback(() => {
    if (directHeartbeatWatchdogRef.current !== null) {
      window.clearTimeout(directHeartbeatWatchdogRef.current);
      directHeartbeatWatchdogRef.current = null;
    }
    isMediaActivelyPlayingRef.current = false;
    watchStatsTracker.updateSlot(pane.slotIndex, null);
  }, [pane.slotIndex]);

  syncWatchTrackerRef.current = () => {
    // Exclude obscured + muted panes immediately in BOTH Direct and Webview modes (independent of 8s suspend delay)
    const isMutedWhileObscured = Boolean(isObscured && effectiveMuted);
    const activeCandidateUrl = useDirectStream
      ? pane.url
      : liveGuestUrlRef.current || pane.url;
    const trackedTarget = resolveTrackedLiveTarget(
      activeCandidateUrl,
      pane.url,
      pane.platform
    );

    const eligible =
      isMediaActivelyPlayingRef.current &&
      !isWebPane &&
      !bossHidden &&
      !hiddenSuspended &&
      !isCastSuspended &&
      !isMutedWhileObscured &&
      trackedTarget !== null &&
      (!useDirectStream || Boolean(directStream?.ok && !directPlayError));

    if (!eligible || !trackedTarget) {
      watchStatsTracker.updateSlot(pane.slotIndex, null);
      return;
    }

    const sameRoomAsPane = useDirectStream || trackedTarget.sameAsInitial;
    const normTrackedRoom = trackedTarget.roomId.trim().toLowerCase();
    const directStreamMatchesTarget = Boolean(
      useDirectStream &&
        directStream &&
        directStream.platform === trackedTarget.platform &&
        directStream.roomId.trim().toLowerCase() === normTrackedRoom
    );
    const boundChannelCandidate =
      sameRoomAsPane && pane.channelId
        ? channelOptions.find((c) => c.id === pane.channelId)
        : undefined;
    const matchedChannel =
      boundChannelCandidate &&
      boundChannelCandidate.platform === trackedTarget.platform &&
      (boundChannelCandidate.roomId || '').trim().toLowerCase() === normTrackedRoom
        ? boundChannelCandidate
        : channelOptions.find(
            (c) =>
              c.platform === trackedTarget.platform &&
              (c.roomId || '').trim().toLowerCase() === normTrackedRoom
          );
    const bookmarkedName = matchedChannel?.name;
    const titleSource = sameRoomAsPane
      ? directStreamMatchesTarget
        ? pane.title || ''
        : matchedChannel?.name || ''
      : liveGuestTitleRef.current || '';
    const titleHead = titleSource.split(' · ')[0]?.trim();
    const displayName =
      bookmarkedName ||
      (directStreamMatchesTarget ? directStream?.anchorName?.trim() : undefined) ||
      titleHead ||
      undefined;

    watchStatsTracker.updateSlot(pane.slotIndex, {
      slotIndex: pane.slotIndex,
      platform: trackedTarget.platform,
      roomId: trackedTarget.roomId,
      hostId: directStreamMatchesTarget
        ? directStream?.hostId || matchedChannel?.hostId
        : matchedChannel?.hostId,
      channelId: matchedChannel?.id ?? (sameRoomAsPane ? pane.channelId : null),
      displayName,
      title: directStreamMatchesTarget
        ? directStream?.title
        : !useDirectStream
          ? liveGuestTitleRef.current || undefined
          : undefined,
      category: directStreamMatchesTarget ? directStream?.category : undefined,
      url: trackedTarget.url,
      unmuted: !effectiveMuted,
      solo: isMiniTarget || isSolo || !canMaximize,
    });
  };

  useEffect(() => {
    syncWatchTrackerRef.current();
  }, [
    isWebPane,
    isMiniTarget,
    isObscured,
    bossHidden,
    hiddenSuspended,
    isCastSuspended,
    useDirectStream,
    parsedTarget?.platform,
    parsedTarget?.roomId,
    directStream?.ok,
    directStream?.hostId,
    directStream?.anchorName,
    directStream?.title,
    directStream?.category,
    directPlayError,
    pane.channelId,
    pane.title,
    pane.platform,
    pane.url,
    channelOptions,
    effectiveMuted,
    isSolo,
    canMaximize,
  ]);

  // Observe pane container width (rAF-throttled) for responsive toolbar & adaptive webpage zoom
  useEffect(() => {
    const node = paneWrapperRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    let rafId: number | null = null;
    const updateWidth = () => {
      rafId = null;
      const nextW = Math.round(node.clientWidth);
      // Ignore 0px when this pane is hidden via display:none during another pane's maximize
      if (nextW <= 0) return;
      setPaneWidth((cur) => (cur === 0 || Math.abs(cur - nextW) >= 4 ? nextW : cur));
    };
    updateWidth();
    const ro = new ResizeObserver(() => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(updateWidth);
    });
    ro.observe(node);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, []);

  const showTempHint = useCallback((msg: string, durationMs = 2600) => {
    setPaneHint(msg);
    window.setTimeout(() => {
      setPaneHint((cur) => (cur === msg ? null : cur));
    }, durationMs);
  }, []);

  // Stagger initial multi-pane webview mounts slightly to avoid cold-start CPU/network spikes
  useEffect(() => {
    if (mountReady) return;
    const timer = window.setTimeout(() => setMountReady(true), pane.slotIndex * 260);
    return () => window.clearTimeout(timer);
  }, [mountReady, pane.slotIndex]);

  // Reset transient state when URL changes (preserving active direct playback when only query/alias changed for the same room!)
  useEffect(() => {
    const nextDirectKey =
      useDirectStream && parsedTarget
        ? `${parsedTarget.platform}:${parsedTarget.roomId.trim().toLowerCase()}`
        : null;
    const isSameDirectTarget = Boolean(
      nextDirectKey && lastDirectTargetKeyRef.current === nextDirectKey
    );
    lastDirectTargetKeyRef.current = nextDirectKey;

    if (isSameDirectTarget) {
      setWebCurrentUrl(pane.url || '');
      setWebAddressInput(pane.url || '');
      liveGuestUrlRef.current = pane.url || '';
      // If stream extraction was still pending or had failed (e.g. stale token), re-extract with the updated URL;
      // if already resolved (`ok: true`), keep playback running with zero interruption!
      if (!directStreamRef.current?.ok) {
        autoRetryCountRef.current = 0;
        setDirectPlayError(null);
        setDirectReloadTick((n) => n + 1);
      }
      return;
    }

    setDomReady(false);
    setIsLoading(Boolean(pane.url));
    setProbing(false);
    setPaneHint(null);
    setWebUaResume(null);
    setWebCurrentUrl(pane.url || '');
    setWebAddressInput(pane.url || '');
    liveGuestUrlRef.current = pane.url || '';
    liveGuestTitleRef.current = '';
    setGuestLiveRoom(null);
    setBookmarkingRoom(false);
    setWebAddressFocused(false);
    setWebCanGoBack(false);
    setWebCanGoForward(false);
    setWebLoadError(null);
    lastAppliedZoomRef.current = null;
    setStreamOptions({ qualities: [], lines: [] });
    setDirectStream(null);
    setDirectStats(null);
    setDirectPlayError(null);
    setDanmakuStatus(null);
    hiddenSuspendedRef.current = false;
    setHiddenSuspended(false);
    autoRetryCountRef.current = 0;
    recentFailTimestampsRef.current = [];
    triedLinesRef.current = new Set();
    stableLineIdRef.current = null;
    playingSinceRef.current = null;
    silentReconnectRef.current = false;
    fallbackQualityIdRef.current = null;
    pendingQualityRef.current = null;
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    stopMediaWatchTracking();
  }, [pane.url, stopMediaWatchTracking]);

  useEffect(() => {
    if (!useDirectStream) {
      lastDirectTargetKeyRef.current = null;
    }
    stopMediaWatchTracking();
  }, [useDirectStream, stopMediaWatchTracking]);

  useEffect(() => {
    return () => {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
      }
      stopMediaWatchTracking();
    };
  }, [stopMediaWatchTracking]);

  // Respond to keyboard-triggered slot reload
  useEffect(() => {
    if (slotReloadTick === lastSlotReloadRef.current) return;
    lastSlotReloadRef.current = slotReloadTick;
    if (!pane.url) return;
    if (useDirectStream) {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      autoRetryCountRef.current = 0;
      recentFailTimestampsRef.current = [];
      triedLinesRef.current = new Set();
      stableLineIdRef.current = null;
      playingSinceRef.current = null;
      silentReconnectRef.current = false;
      fallbackQualityIdRef.current = null;
      setFallbackResetSeq((s) => s + 1);
      setDirectPlayError(null);
      setDirectReloadTick((n) => n + 1);
    } else if (webviewRef.current) {
      try {
        webviewRef.current.reload();
      } catch {
        // Ignore
      }
    }
  }, [slotReloadTick, pane.url, useDirectStream]);

  // Gracefully suspend invisible + muted streams after an 8s grace period (saves 100% bandwidth & decode
  // during long single-pane maximize / fullscreen / boss-key hide while keeping brief switches instant
  // and NEVER cutting audio for unmuted background listening).
  const shouldSuspendHidden = Boolean(
    useDirectStream && isObscured && (effectiveMuted || bossHidden)
  );
  useEffect(() => {
    if (!shouldSuspendHidden) {
      if (hiddenSuspendedRef.current) {
        hiddenSuspendedRef.current = false;
        setHiddenSuspended(false);
        silentReconnectRef.current = true;
        setDirectPlayError(null);
        setDirectReloadTick((n) => n + 1);
      }
      return;
    }
    const timer = window.setTimeout(() => {
      hiddenSuspendedRef.current = true;
      setHiddenSuspended(true);
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [shouldSuspendHidden]);

  const wasCastSuspendedRef = useRef(false);
  useEffect(() => {
    if (isCastSuspended) {
      wasCastSuspendedRef.current = true;
      stopMediaWatchTracking();
      return;
    }
    if (wasCastSuspendedRef.current) {
      wasCastSuspendedRef.current = false;
      if (useDirectStream && !hiddenSuspendedRef.current) {
        silentReconnectRef.current = true;
        setDirectPlayError(null);
        setDirectReloadTick((n) => n + 1);
      }
    }
  }, [isCastSuspended, useDirectStream, stopMediaWatchTracking]);

  // Shallow-compare stats updates so LivePane does not re-render when badge text is unchanged
  const handleDirectStats = useCallback(
    (next: { protocol: 'FLV' | 'HLS'; latencySec: number | null; resolution?: string }) => {
      const roundedLatency = next.latencySec !== null ? Math.round(next.latencySec) : null;
      setDirectStats((prev) => {
        if (
          prev &&
          prev.protocol === next.protocol &&
          prev.latencySec === roundedLatency &&
          prev.resolution === next.resolution
        ) {
          return prev;
        }
        return {
          protocol: next.protocol,
          latencySec: roundedLatency,
          resolution: next.resolution,
        };
      });
    },
    []
  );

  // Manage native main-process WebSocket danmaku lifecycle & status for this slot
  // (DanmakuOverlay subscribes directly to batch IPC so danmaku bursts never re-render LivePane!)
  useEffect(() => {
    if (
      !useDirectStream ||
      !localDanmakuOn ||
      !directStream?.ok ||
      !parsedTarget ||
      hiddenSuspended ||
      isCastSuspended ||
      typeof window.livehub?.startDanmaku !== 'function'
    ) {
      setDanmakuStatus(null);
      if (typeof window.livehub?.stopDanmaku === 'function') {
        void window.livehub.stopDanmaku(pane.slotIndex);
      }
      return;
    }

    if (!supportsDirectDanmaku(parsedTarget.platform)) {
      setDanmakuStatus({
        slotIndex: pane.slotIndex,
        state: 'disconnected',
        platform: parsedTarget.platform,
        message: '小红书暂不支持直连弹幕，切网页模式可看/发评论',
      });
      if (typeof window.livehub?.stopDanmaku === 'function') {
        void window.livehub.stopDanmaku(pane.slotIndex);
      }
      return;
    }

    const unsubStatus = subscribeSlotDanmakuStatus(pane.slotIndex, (ev) => {
      setDanmakuStatus(ev);
    });

    void window.livehub.startDanmaku(pane.slotIndex, parsedTarget.platform, parsedTarget.roomId);

    return () => {
      unsubStatus();
      setDanmakuStatus(null);
      void window.livehub.stopDanmaku(pane.slotIndex);
    };
  }, [
    useDirectStream,
    localDanmakuOn,
    directStream?.ok,
    hiddenSuspended,
    isCastSuspended,
    parsedTarget?.platform,
    parsedTarget?.roomId,
    pane.slotIndex,
  ]);

  // Background couch auto-recovery: if all initial retries failed due to a temporary network/Wi-Fi drop
  // (while the room is NOT offline), gently re-attempt every 12s so playback recovers hands-free
  useEffect(() => {
    const isErrorState =
      useDirectStream &&
      !isLoading &&
      Boolean(pane.url) &&
      (Boolean(directPlayError) || (directStream !== null && !directStream.ok)) &&
      directStream?.status !== 'offline';
    if (!isErrorState) return;

    const timer = window.setTimeout(() => {
      autoRetryCountRef.current = 0;
      setDirectPlayError(null);
      if (!trySwitchFallbackLine('正在尝试备用线路自动恢复')) {
        setDirectReloadTick((n) => n + 1);
      }
    }, 12000);
    return () => window.clearTimeout(timer);
  }, [useDirectStream, isLoading, pane.url, directPlayError, directStream]);

  // Direct low-latency FLV/HLS stream extraction when in Pure (Direct) mode
  useEffect(() => {
    if (!useDirectStream || !parsedTarget || hiddenSuspendedRef.current || isCastSuspended) return;
    let cancelled = false;
    const isSilent = silentReconnectRef.current;
    silentReconnectRef.current = false;
    if (!isSilent) {
      setIsLoading(true);
    }
    setDirectPlayError(null);

    const effectiveLineId = directLineId || stableLineIdRef.current || undefined;

    const timer = window.setTimeout(() => {
      const binding = paneBindingRef.current;
      const slotIndex = binding.slotIndex;
      const expectedUrl = binding.url;
      if (cancelled || !expectedUrl || slotIndex !== pane.slotIndex) return;
      const target = parseLiveInput(expectedUrl, binding.platform ?? undefined);
      if (!target.ok || target.roomId !== parsedTarget.roomId || target.platform !== parsedTarget.platform) return;
      const navigationGeneration = getPaneNavigationGeneration(slotIndex);
      const isCurrentPlayback = () => !cancelled && matchesPanePlayback(paneBindingRef.current, binding);
      void window.livehub
        .resolveStream({
          platform: parsedTarget.platform,
          roomId: parsedTarget.roomId,
          ...(parsedTarget.platform === 'xiaohongshu' ? { roomUrl: expectedUrl } : {}),
          ...(binding.channelId ? { playerBinding: { channelId: binding.channelId, expectedUrl } } : {}),
          qualityId: directQualityId,
          lineId: effectiveLineId,
          autoHighestQuality,
          supportsHevc,
          supportedCodecs: getClientFlvCodecCapabilities(),
        })
        .then((res) => {
          if (!isCurrentPlayback()) return;
          setDirectStream(res);
          setDirectStreamSeq((s) => s + 1);
          const fbId = fallbackQualityIdRef.current;
          const preserveFallbackActive = Boolean(
            fbId &&
              res.flvFallbackUrl &&
              res.flvFallbackQualityId === fbId &&
              (res.qualities || []).some((q) => q.id === fbId)
          );
          if (!preserveFallbackActive) {
            fallbackQualityIdRef.current = null;
          }
          const effectiveQualities = preserveFallbackActive
            ? (res.qualities || []).map((q) => ({ ...q, active: q.id === fbId }))
            : res.qualities || [];
          setStreamOptions({ qualities: effectiveQualities, lines: res.lines || [] });
          const stillBound = paneBindingRef.current === binding &&
            getPaneNavigationGeneration(slotIndex) === navigationGeneration;
          if (stillBound && (res.anchorName || res.title)) {
            const displayTitle = res.anchorName
              ? res.title && res.title !== res.anchorName
                ? `${res.anchorName} · ${res.title}`
                : res.anchorName
              : res.title || '';
            if (displayTitle) {
              onUpdateTitleRef.current(pane.slotIndex, displayTitle);
            }
          }
          if (stillBound && binding.channelId &&
              (res.category || res.hostId || res.anchorName || res.status === 'offline' || res.status === 'live')) {
            onDetectedCategoryRef.current?.({
              channelId: binding.channelId,
              expectedUrl,
              slotIndex,
              navigationGeneration,
              platform: parsedTarget.platform,
              roomId: parsedTarget.roomId,
            }, res);
          }
          const pendingQ = pendingQualityRef.current;
          pendingQualityRef.current = null;
          const actualActiveQ = (res.qualities || []).find((q) => q.active);
          if (res.ok && pendingQ && actualActiveQ && actualActiveQ.id !== pendingQ.id) {
            onUpdatePanePrefs(pane.slotIndex, { preferredQualityId: undefined });
            showTempHint(
              !isPlatformLoggedIn
                ? `「${pendingQ.label}」受平台限制未能切到，已保持「${actualActiveQ.label}」（请先登录解锁）`
                : `平台限制未能切到「${pendingQ.label}」，已自动保持「${actualActiveQ.label}」（可切「网页」模式尝试）`,
              4600
            );
          } else if (res.ok && !isPlatformLoggedIn && (res.qualities || []).some((q) => q.locked)) {
            const lockedFirst = (res.qualities || []).find((q) => q.locked);
            const pName = PLATFORMS[res.platform]?.shortName || '';
            const curLabel = actualActiveQ?.label || '当前画质';
            showTempHint(
              `${pName}未登录仅限${curLabel}，点「登录解锁蓝光」可解锁${lockedFirst?.label || '更高画质'}`,
              4500
            );
          }
          if (!res.ok) {
            if (res.status !== 'offline' && autoRetryCountRef.current < 3) {
              autoRetryCountRef.current += 1;
              const delayMs = autoRetryCountRef.current * 1200;
              showTempHint(`拉流重试中 (${autoRetryCountRef.current}/3)...`);
              if (retryTimerRef.current !== null) {
                window.clearTimeout(retryTimerRef.current);
              }
              retryTimerRef.current = window.setTimeout(() => {
                retryTimerRef.current = null;
                setDirectReloadTick((n) => n + 1);
              }, delayMs);
              return;
            }
            setIsLoading(false);
          }
        })
        .catch((err) => {
          if (!isCurrentPlayback()) return;
          if (autoRetryCountRef.current < 3) {
            autoRetryCountRef.current += 1;
            const delayMs = autoRetryCountRef.current * 1200;
            showTempHint(`网络波动，正在重试拉流 (${autoRetryCountRef.current}/3)...`);
            if (retryTimerRef.current !== null) {
              window.clearTimeout(retryTimerRef.current);
            }
            retryTimerRef.current = window.setTimeout(() => {
              retryTimerRef.current = null;
              setDirectReloadTick((n) => n + 1);
            }, delayMs);
            return;
          }
          setDirectStream({
            ok: false,
            platform: parsedTarget.platform,
            roomId: parsedTarget.roomId,
            status: 'error',
            referer: '',
            qualities: [],
            lines: [],
            error: err instanceof Error ? err.message : '抓流请求失败',
          });
          setIsLoading(false);
        });
    }, 60);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    useDirectStream,
    parsedTarget?.platform,
    parsedTarget?.roomId,
    directQualityId,
    directLineId,
    autoHighestQuality,
    directReloadTick,
    supportsHevc,
    platformReloadEpoch,
    pane.slotIndex,
    isCastSuspended,
    getPaneNavigationGeneration,
  ]);

  // Attach Electron webview lifecycle & IPC listeners (both live Web mode and Free-Web mode)
  useEffect(() => {
    const el = webviewRef.current;
    if (useDirectStream || !el || !pane.url || !mountReady) return;
    if (!isWebPane && !webviewPreloadPath) return;

    const pendingTimers = new Set<number>();
    const scheduleTimer = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        pendingTimers.delete(id);
        fn();
      }, ms);
      pendingTimers.add(id);
      return id;
    };
    let inHtmlFullscreen = false;

    const syncFreeWebNav = () => {
      if (!isWebPane) return;
      try {
        const nextBack = Boolean(el.canGoBack?.());
        const nextFwd = Boolean(el.canGoForward?.());
        setWebCanGoBack((cur) => (cur === nextBack ? cur : nextBack));
        setWebCanGoForward((cur) => (cur === nextFwd ? cur : nextFwd));
        const curUrl = el.getURL?.();
        if (curUrl) {
          setWebCurrentUrl((cur) => (cur === curUrl ? cur : curUrl));
          if (!webAddressFocusedRef.current) {
            setWebAddressInput((cur) => (cur === curUrl ? cur : curUrl));
          }
        }
      } catch {
        // Ignore transient navigation errors
      }
    };

    const registerFreeWeb = () => {
      if (!isWebPane || typeof window.livehub?.registerFreeWebContents !== 'function') return;
      try {
        const wcId = el.getWebContentsId();
        if (wcId) {
          void window.livehub.registerFreeWebContents(wcId);
        }
      } catch {
        // Not ready yet
      }
    };

    const applyFreeWebAdaptation = () => {
      if (!isWebPane) return;
      const z = effectiveWebZoomRef.current;
      try {
        let actualZoom: number | null = null;
        try {
          actualZoom = el.getZoomFactor();
        } catch {
          actualZoom = null;
        }
        if (actualZoom !== null && Math.abs(actualZoom - z) < 0.005) {
          lastAppliedZoomRef.current = z;
          return;
        }
        el.setZoomFactor(z);
        lastAppliedZoomRef.current = z;
      } catch {
        // Ignore if guest is not attached yet
      }
    };

    const handleStartLoading = () => {
      setIsLoading(true);
      setWebLoadError(null);
      if (!isWebPane) {
        isMediaActivelyPlayingRef.current = false;
        syncWatchTrackerRef.current();
      }
      registerFreeWeb();
    };

    const handleStopLoading = () => {
      setIsLoading(false);
      syncFreeWebNav();
    };

    const handleFailLoad = (event: Event) => {
      setIsLoading(false);
      if (!isWebPane) {
        const failSub = event as CustomEvent & { isMainFrame?: boolean; errorCode?: number };
        if (failSub.isMainFrame !== false && failSub.errorCode !== -3) {
          isMediaActivelyPlayingRef.current = false;
          syncWatchTrackerRef.current();
        }
        return;
      }
      const failEv = event as CustomEvent & {
        errorCode?: number;
        errorDescription?: string;
        validatedURL?: string;
        isMainFrame?: boolean;
      };
      // Ignore benign aborted loads (-3, e.g. redirects / SPA route changes) and sub-frame failures
      if (failEv.isMainFrame === false || failEv.errorCode === -3) return;
      setWebLoadError({
        code: failEv.errorCode ?? -1,
        desc: failEv.errorDescription || '页面加载失败',
        url: failEv.validatedURL || pane.url || '',
      });
    };

    const handleFinishLoad = () => {
      setIsLoading(false);
      setWebLoadError(null);
      syncFreeWebNav();
      applyFreeWebAdaptation();
    };

    const tryBoostFreeWebVideoQuality = () => {
      if (!isWebPane || !autoHighestQualityRef.current) return;
      try {
        const href = (el.getURL?.() || pane.url || '').toLowerCase();
        if (!href.includes('douyin.com') && !href.includes('bilibili.com/video/')) return;
        void el.executeJavaScript?.(FREE_WEB_HD_SCRIPT)?.catch(() => {});
      } catch {
        // Ignore if guest is navigating
      }
    };

    const handleDomReady = () => {
      setDomReady(true);
      setIsLoading(false);
      try {
        el.setAudioMuted(effectiveMutedRef.current);
        if (isWebPane) {
          registerFreeWeb();
          applyFreeWebAdaptation();
          syncFreeWebNav();
          void el.insertCSS?.(FREE_WEB_POLISH_CSS)?.catch(() => {});
          scheduleTimer(tryBoostFreeWebVideoQuality, 1600);
        } else {
          el.send('livehub:config', purifyConfigRef.current);
          scheduleTimer(() => {
            try {
              const rect = el.getBoundingClientRect();
              void window.livehub.wakeWebview(el.getWebContentsId(), rect.width, rect.height);
            } catch {
              // Ignore
            }
          }, 1600);
        }
      } catch {
        // Ignore transient webview attach errors
      }
    };

    const handleLiveGuestUrlChange = (nextUrl: string, isFullDocumentNav: boolean) => {
      if (nextUrl !== liveGuestUrlRef.current || isFullDocumentNav) guestNavigationRef.current += 1;
      if (!nextUrl || nextUrl === 'about:blank') return;
      const prevResolved = resolveTrackedLiveTarget(
        liveGuestUrlRef.current || pane.url,
        pane.url,
        pane.platform
      );
      const nextResolved = resolveTrackedLiveTarget(nextUrl, pane.url, pane.platform);
      const roomChanged = (prevResolved?.key ?? null) !== (nextResolved?.key ?? null);

      const parsedGuest = parseLiveInput(nextUrl, pane.platform ?? undefined);
      if (parsedGuest.ok && isLivePlatform(parsedGuest.platform) && parsedGuest.roomId !== 'home') {
        const guestPlatform: PlatformId = parsedGuest.platform;
        const guestRoomId = parsedGuest.roomId;
        const guestUrl = parsedGuest.url;
        setGuestLiveRoom((cur) =>
          cur &&
          cur.platform === guestPlatform &&
          cur.roomId === guestRoomId &&
          cur.url === guestUrl
            ? cur
            : {
                platform: guestPlatform,
                roomId: guestRoomId,
                url: guestUrl,
              }
        );
      } else {
        setGuestLiveRoom(null);
      }

      liveGuestUrlRef.current = nextUrl;
      if (roomChanged) {
        liveGuestTitleRef.current = '';
      }
      if (isFullDocumentNav || roomChanged) {
        // Settle previous room immediately; new room must confirm active playback before accruing time
        isMediaActivelyPlayingRef.current = false;
        syncWatchTrackerRef.current();
        if (!isFullDocumentNav && roomChanged && nextResolved) {
          // For SPA room switches that reuse an audible <video> element without re-emitting media-started-playing
          scheduleTimer(() => {
            try {
              if (
                liveGuestUrlRef.current === nextUrl &&
                !isMediaActivelyPlayingRef.current &&
                Boolean(el.isCurrentlyAudible?.())
              ) {
                isMediaActivelyPlayingRef.current = true;
                syncWatchTrackerRef.current();
              }
            } catch {
              // Ignore if guest detached
            }
          }, 900);
        }
      }
    };

    const handleStartNavigation = (event: Event) => {
      const navigation = event as Event & { isMainFrame?: boolean };
      if (!isWebPane && navigation.isMainFrame) guestNavigationRef.current += 1;
    };

    const handleNavigate = (event: Event) => {
      const navEv = event as CustomEvent & { url?: string; isMainFrame?: boolean };
      if (!isWebPane) {
        if (navEv.isMainFrame !== false && navEv.url) {
          handleLiveGuestUrlChange(navEv.url, true);
        }
        return;
      }
      if (navEv.url) {
        const nextUrl = navEv.url;
        setWebCurrentUrl((cur) => (cur === nextUrl ? cur : nextUrl));
        if (!webAddressFocusedRef.current) {
          setWebAddressInput((cur) => (cur === nextUrl ? cur : nextUrl));
        }
      }
      syncFreeWebNav();
      // Re-verify actual Chromium zoom on document navigation (no-op if already matched)
      applyFreeWebAdaptation();
    };

    const handleNavigateInPage = (event: Event) => {
      const navEv = event as CustomEvent & { url?: string; isMainFrame?: boolean };
      if (!isWebPane) {
        if (navEv.isMainFrame !== false && navEv.url) {
          handleLiveGuestUrlChange(navEv.url, false);
        }
        return;
      }
      if (navEv.url) {
        const nextUrl = navEv.url;
        setWebCurrentUrl((cur) => (cur === nextUrl ? cur : nextUrl));
        if (!webAddressFocusedRef.current) {
          setWebAddressInput((cur) => (cur === nextUrl ? cur : nextUrl));
        }
      }
      try {
        const nextBack = Boolean(el.canGoBack?.());
        const nextFwd = Boolean(el.canGoForward?.());
        setWebCanGoBack((cur) => (cur === nextBack ? cur : nextBack));
        setWebCanGoForward((cur) => (cur === nextFwd ? cur : nextFwd));
      } catch {
        // Ignore
      }
      scheduleTimer(tryBoostFreeWebVideoQuality, 900);
    };

    const handleMediaPlay = () => {
      setIsLoading(false);
      if (!isWebPane) {
        isMediaActivelyPlayingRef.current = true;
        syncWatchTrackerRef.current();
      }
      try {
        el.setAudioMuted(effectiveMutedRef.current);
        if (isWebPane) {
          scheduleTimer(tryBoostFreeWebVideoQuality, 500);
        }
      } catch {
        // Ignore
      }
    };

    const handleMediaPaused = () => {
      if (!isWebPane) {
        isMediaActivelyPlayingRef.current = false;
        syncWatchTrackerRef.current();
      }
    };

    const handleEnterHtmlFullscreen = () => {
      inHtmlFullscreen = true;
      onWebviewHtmlFullscreenChangeRef.current(pane.slotIndex, true);
    };

    const handleLeaveHtmlFullscreen = () => {
      inHtmlFullscreen = false;
      onWebviewHtmlFullscreenChangeRef.current(pane.slotIndex, false);
    };

    const handleIpcMessage = (event: Event) => {
      if (isWebPane) return;
      const ipcEvent = event as CustomEvent & { channel?: string; args?: unknown[] };
      if (ipcEvent.channel === 'livehub:meta' && Array.isArray(ipcEvent.args) && ipcEvent.args[0]) {
        const meta = ipcEvent.args[0] as { title?: string; url?: string; hasVideo?: boolean };
        if (meta.url && meta.url !== liveGuestUrlRef.current) {
          handleLiveGuestUrlChange(meta.url, false);
        }
        const cleanMetaTitle = meta.title?.trim() || '';
        const isPlazaOrGenericFallback =
          (pane.platform === 'douyin' &&
            parsedTarget?.roomId !== 'home' &&
            /^(抖音直播广场|抖音直播|直播广场|抖音-记录美好生活)$/i.test(cleanMetaTitle)) ||
          (pane.platform === 'xiaohongshu' &&
            /^(小红书|小红书直播|小红书直播广场|小红书\s*-\s*你的生活指南)$/i.test(
              cleanMetaTitle
            ));
        if (cleanMetaTitle && !isPlazaOrGenericFallback) {
          liveGuestTitleRef.current = cleanMetaTitle;
          syncWatchTrackerRef.current();
          onUpdateTitleRef.current(pane.slotIndex, cleanMetaTitle);
        }
        if (meta.hasVideo) {
          setIsLoading(false);
        }
      } else if (
        ipcEvent.channel === 'livehub:stream-options' &&
        Array.isArray(ipcEvent.args) &&
        ipcEvent.args[0]
      ) {
        const info = ipcEvent.args[0] as StreamOptionsInfo;
        const qualities = Array.isArray(info.qualities) ? info.qualities : [];
        const lines = Array.isArray(info.lines) ? info.lines : [];
        setStreamOptions({ qualities, lines });
        setProbing(false);
        if (qualities.length > 0 || lines.length > 0) {
          setPaneHint(null);
        }
      }
    };

    el.addEventListener('did-start-loading', handleStartLoading);
    el.addEventListener('did-stop-loading', handleStopLoading);
    el.addEventListener('did-finish-load', handleFinishLoad);
    el.addEventListener('did-fail-load', handleFailLoad);
    el.addEventListener('dom-ready', handleDomReady);
    el.addEventListener('did-start-navigation', handleStartNavigation);
    el.addEventListener('did-navigate', handleNavigate);
    el.addEventListener('did-navigate-in-page', handleNavigateInPage);
    el.addEventListener('media-started-playing', handleMediaPlay);
    el.addEventListener('media-paused', handleMediaPaused);
    el.addEventListener('enter-html-full-screen', handleEnterHtmlFullscreen);
    el.addEventListener('leave-html-full-screen', handleLeaveHtmlFullscreen);
    el.addEventListener('ipc-message', handleIpcMessage);

    return () => {
      pendingTimers.forEach((id) => window.clearTimeout(id));
      pendingTimers.clear();
      if (inHtmlFullscreen) {
        onWebviewHtmlFullscreenChangeRef.current(pane.slotIndex, false);
      }
      el.removeEventListener('did-start-loading', handleStartLoading);
      el.removeEventListener('did-stop-loading', handleStopLoading);
      el.removeEventListener('did-finish-load', handleFinishLoad);
      el.removeEventListener('did-fail-load', handleFailLoad);
      el.removeEventListener('dom-ready', handleDomReady);
      el.removeEventListener('did-start-navigation', handleStartNavigation);
      el.removeEventListener('did-navigate', handleNavigate);
      el.removeEventListener('did-navigate-in-page', handleNavigateInPage);
      el.removeEventListener('media-started-playing', handleMediaPlay);
      el.removeEventListener('media-paused', handleMediaPaused);
      el.removeEventListener('enter-html-full-screen', handleEnterHtmlFullscreen);
      el.removeEventListener('leave-html-full-screen', handleLeaveHtmlFullscreen);
      el.removeEventListener('ipc-message', handleIpcMessage);
    };
  }, [useDirectStream, isWebPane, pane.url, pane.slotIndex, webviewPreloadPath, mountReady, webUaMode]);

  // Keep adaptive/manual zoom factor synced smoothly (debounced during auto-resize to prevent OOPIF thrashing)
  useEffect(() => {
    const el = webviewRef.current;
    if (!isWebPane || !el || !domReady) return;
    let currentActual: number | null = null;
    try {
      currentActual = el.getZoomFactor();
    } catch {
      currentActual = lastAppliedZoomRef.current;
    }
    if (
      currentActual !== null &&
      Math.abs(currentActual - effectiveWebZoom) < 0.005 &&
      lastAppliedZoomRef.current !== null &&
      Math.abs(lastAppliedZoomRef.current - effectiveWebZoom) < 0.005
    ) {
      return;
    }
    const apply = () => {
      try {
        el.setZoomFactor(effectiveWebZoom);
        lastAppliedZoomRef.current = effectiveWebZoom;
      } catch {
        // Ignore if guest is navigating
      }
    };
    if (webZoomSetting === 'auto') {
      const timer = window.setTimeout(apply, 95);
      return () => window.clearTimeout(timer);
    }
    apply();
  }, [isWebPane, effectiveWebZoom, webZoomSetting, domReady]);

  // Keep mute state synced after domReady
  useEffect(() => {
    const el = webviewRef.current;
    if (!el || !domReady) return;
    try {
      el.setAudioMuted(effectiveMuted);
    } catch {
      // Ignore if guest is navigating
    }
  }, [effectiveMuted, domReady]);

  // Keep purification config synced after domReady (live webviews only)
  useEffect(() => {
    const el = webviewRef.current;
    if (isWebPane || !el || !domReady) return;
    try {
      const cfg: WebviewPurifyConfig = {
        mode: pane.mode,
        autoHighestQuality,
        hideGiftEffects,
        danmakuEnabled: localDanmakuOn,
      };
      el.send('livehub:config', cfg);
    } catch {
      // Ignore
    }
  }, [isWebPane, pane.mode, autoHighestQuality, hideGiftEffects, localDanmakuOn, domReady]);

  // Auto-reload webview when platform login status changes or manual refresh triggered
  const lastEpochPlatformRef = useRef<PlatformId | null>(webCookiePlatform);
  useEffect(() => {
    const activePlat = isWebPane ? webCookiePlatform : isLivePlatform(pane.platform) ? pane.platform : null;
    if (lastEpochPlatformRef.current !== activePlat) {
      // Switching to a different site in the address bar updates the baseline without spuriously reloading
      lastEpochPlatformRef.current = activePlat;
      lastEpochRef.current = effectivePlatformReloadEpoch;
      return;
    }
    if (effectivePlatformReloadEpoch === lastEpochRef.current) return;
    lastEpochRef.current = effectivePlatformReloadEpoch;
    const el = webviewRef.current;
    if (el && pane.url && domReady) {
      try {
        el.reload();
      } catch {
        // Ignore
      }
    }
  }, [effectivePlatformReloadEpoch, isWebPane, webCookiePlatform, pane.platform, pane.url, domReady]);

  const handleQuickSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (quickResolving) return;
    const syncRes = parseLiveInput(quickInput);
    if (syncRes.ok) {
      const needsEnrich =
        (syncRes.platform === 'douyu' ||
          (syncRes.platform === 'xiaohongshu' && syncRes.roomId !== 'home')) &&
        typeof window.livehub?.resolveLiveInput === 'function';
      if (needsEnrich) {
        setQuickResolving(true);
        setQuickError(
          syncRes.platform === 'douyu' ? '正在解析斗鱼真实房间号...' : '正在获取小红书直播间信息...'
        );
        try {
          const resolved = await window.livehub.resolveLiveInput(quickInput);
          if (resolved.ok && resolved.platform && resolved.roomId && resolved.url) {
            setQuickError(null);
            setQuickPendingRoomId(null);
            setQuickInput('');
            onLoadUrlInPane(
              pane.slotIndex,
              resolved.url,
              resolved.suggestedName ||
                `${getChannelPlatformMeta(resolved.platform).shortName} ${resolved.roomId}`,
              null,
              resolved.platform
            );
            return;
          }
        } finally {
          setQuickResolving(false);
        }
      }
      setQuickError(null);
      setQuickPendingRoomId(null);
      setQuickInput('');
      onLoadUrlInPane(
        pane.slotIndex,
        syncRes.url,
        syncRes.suggestedName ||
          (syncRes.platform === 'web'
            ? formatWebUrlLabel(syncRes.url)
            : `${getChannelPlatformMeta(syncRes.platform).shortName} ${syncRes.roomId}`),
        null,
        syncRes.platform
      );
      return;
    }

    if (syncRes.needsShortResolve && window.livehub?.resolveLiveInput) {
      setQuickResolving(true);
      setQuickError(syncRes.reason);
      try {
        const resolved = await window.livehub.resolveLiveInput(quickInput);
        if (resolved.ok && resolved.platform && resolved.roomId && resolved.url) {
          setQuickError(null);
          setQuickPendingRoomId(null);
          setQuickInput('');
          onLoadUrlInPane(
            pane.slotIndex,
            resolved.url,
            resolved.suggestedName ||
              (resolved.platform === 'web'
                ? formatWebUrlLabel(resolved.url)
                : `${getChannelPlatformMeta(resolved.platform).shortName} ${resolved.roomId}`),
            null,
            resolved.platform
          );
          return;
        }
        if (resolved.needsPlatform && resolved.roomId) {
          setQuickPendingRoomId(resolved.roomId);
        }
        setQuickError(resolved.reason || '无法识别该链接');
      } finally {
        setQuickResolving(false);
      }
      return;
    }

    if (syncRes.needsPlatform && syncRes.roomId) {
      setQuickPendingRoomId(syncRes.roomId);
      setQuickError(syncRes.reason);
      return;
    }
    setQuickPendingRoomId(null);
    setQuickError(syncRes.reason);
  };

  const handleQuickPickPlatform = async (platform: PlatformId) => {
    if (!quickPendingRoomId || quickResolving) return;
    if (platform === 'xiaohongshu') {
      const check = parseLiveInput(quickPendingRoomId, 'xiaohongshu');
      if (!check.ok) {
        setQuickError(check.reason);
        return;
      }
    }
    if (
      (platform === 'douyu' || platform === 'xiaohongshu') &&
      typeof window.livehub?.resolveLiveInput === 'function'
    ) {
      setQuickResolving(true);
      setQuickError(
        platform === 'douyu' ? '正在解析斗鱼真实房间号...' : '正在获取小红书直播间信息...'
      );
      try {
        const resolved = await window.livehub.resolveLiveInput(quickPendingRoomId, platform);
        if (resolved.ok && resolved.platform && resolved.roomId && resolved.url) {
          setQuickError(null);
          setQuickPendingRoomId(null);
          setQuickInput('');
          onLoadUrlInPane(
            pane.slotIndex,
            resolved.url,
            resolved.suggestedName ||
              `${getChannelPlatformMeta(resolved.platform).shortName} ${resolved.roomId}`,
            null,
            resolved.platform
          );
          return;
        }
      } finally {
        setQuickResolving(false);
      }
    }
    const res = parseLiveInput(quickPendingRoomId, platform);
    if (res.ok) {
      setQuickError(null);
      setQuickPendingRoomId(null);
      setQuickInput('');
      onLoadUrlInPane(
        pane.slotIndex,
        res.url,
        `${getChannelPlatformMeta(res.platform).shortName} ${res.roomId}`,
        null,
        res.platform
      );
    } else {
      setQuickError(res.reason);
    }
  };

  const freeWebDetectedLiveRoom = useMemo(() => {
    if (!isWebPane || !webCurrentUrl) return null;
    const p = parseLiveInput(webCurrentUrl);
    if (p.ok && isLivePlatform(p.platform) && p.roomId !== 'home') {
      return { platform: p.platform, roomId: p.roomId, url: p.url };
    }
    return null;
  }, [isWebPane, webCurrentUrl]);

  const isPlazaPane = parsedTarget?.roomId === 'home';
  const activeNavigatedGuestRoom =
    !isWebPane &&
    !useDirectStream &&
    guestLiveRoom &&
    (isPlazaPane || guestLiveRoom.roomId !== parsedTarget?.roomId)
      ? guestLiveRoom
      : null;

  const handleBookmarkNavigatedRoom = async () => {
    if (!activeNavigatedGuestRoom || !onBookmarkFromPane || bookmarkingRoom) return;
    const targetSnap = activeNavigatedGuestRoom;
    const getGuestUrl = () => {
      try {
        return webviewRef.current?.getURL() ?? '';
      } catch {
        return '';
      }
    };
    const guestUrl = getGuestUrl();
    if (!matchesWebviewBookmarkTarget(guestUrl, targetSnap)) return;
    const initialBinding = paneBindingRef.current;
    const slotIndex = initialBinding.slotIndex;
    const slotGeneration = getPaneNavigationGeneration(slotIndex);
    const guestGeneration = guestNavigationRef.current;
    const isSameNavigation = () => guestNavigationRef.current === guestGeneration &&
      getPaneNavigationGeneration(slotIndex) === slotGeneration;
    const canBind = () => paneBindingRef.current === initialBinding && isSameNavigation() && getGuestUrl() === guestUrl;
    const titleSnap = liveGuestTitleRef.current;
    setBookmarkingRoom(true);
    try {
      let hostId: string | undefined;
      let suggestedName: string | undefined;
      let finalUrl = targetSnap.url;
      if (typeof window.livehub?.resolveLiveInput === 'function') {
        const resolved = await window.livehub
          .resolveLiveInput(targetSnap.url, targetSnap.platform)
          .catch(() => null);
        if (resolved?.ok && resolved.url) {
          finalUrl = resolved.url;
          hostId = resolved.hostId;
          suggestedName = resolved.suggestedName;
        }
      }
      if (!canBind()) return;
      const cleanGuestTitle = titleSnap
        .replace(/的小红书直播间$|的抖音直播间$|\s*-\s*小红书$/g, '')
        .trim();
      const meta = getChannelPlatformMeta(targetSnap.platform);
      const displayName =
        suggestedName ||
        cleanGuestTitle ||
        `${meta.shortName} ${targetSnap.roomId}`;
      const existingIds = new Set(channelOptions.map((c) => c.id));
      const newCh: Channel = {
        id: createUniqueChannelId(
          targetSnap.platform,
          targetSnap.roomId,
          existingIds
        ),
        platform: targetSnap.platform,
        roomId: targetSnap.roomId,
        ...(hostId ? { hostId } : {}),
        name: displayName,
        group: '综合',
        url: finalUrl,
        pinned: false,
        remarkLocked: false,
        groupLocked: false,
        createdAt: Date.now(),
      };
      const result = await onBookmarkFromPane(newCh, slotIndex, canBind);
      if (isSameNavigation()) {
        showTempHint(result.ok
          ? result.persisted === false ? `已添加「${displayName}」，正在重试保存` : `已收藏「${displayName}」`
          : result.error || '收藏失败，请重试');
      }
    } finally {
      setBookmarkingRoom(false);
    }
  };

  const handleReload = () => {
    if (useDirectStream) {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      autoRetryCountRef.current = 0;
      recentFailTimestampsRef.current = [];
      triedLinesRef.current = new Set();
      stableLineIdRef.current = null;
      playingSinceRef.current = null;
      silentReconnectRef.current = false;
      fallbackQualityIdRef.current = null;
      setFallbackResetSeq((s) => s + 1);
      setDirectPlayError(null);
      setDirectReloadTick((n) => n + 1);
      return;
    }
    const el = webviewRef.current;
    if (el) {
      const retryUrl = isWebPane ? webLoadError?.url || webCurrentUrl || pane.url : null;
      setWebLoadError(null);
      try {
        if (isWebPane && retryUrl && (!domReady || webLoadError)) {
          void el.loadURL(retryUrl).catch(() => {});
        } else {
          el.reload();
        }
      } catch {
        if (retryUrl) {
          try {
            void el.loadURL(retryUrl).catch(() => {});
          } catch {
            // Ignore
          }
        }
      }
    }
  };

  const trySwitchFallbackLine = (customReason?: string): boolean => {
    const lines = streamOptions.lines;
    if (!lines || lines.length <= 1) return false;
    const currentId =
      lines.find((l) => l.active)?.id || directLineId || stableLineIdRef.current || lines[0]?.id;
    const currentIdx = Math.max(
      0,
      lines.findIndex((l) => l.id === currentId)
    );
    if (currentId) triedLinesRef.current.add(currentId);

    // Search circularly from currentIdx + 1 for the next untried line
    let nextLine = null;
    for (let offset = 1; offset < lines.length; offset++) {
      const candidate = lines[(currentIdx + offset) % lines.length];
      if (candidate && !triedLinesRef.current.has(candidate.id)) {
        nextLine = candidate;
        break;
      }
    }

    // If all lines were already tried in this session, wrap around circularly to the next line
    // so line failover never gets permanently stuck on long watching sessions
    if (!nextLine) {
      triedLinesRef.current = new Set(currentId ? [currentId] : []);
      nextLine = lines[(currentIdx + 1) % lines.length] || null;
    }
    if (!nextLine || nextLine.id === currentId) return false;

    triedLinesRef.current.add(nextLine.id);
    stableLineIdRef.current = null;
    playingSinceRef.current = null;
    recentFailTimestampsRef.current = [];
    silentReconnectRef.current = true;
    showTempHint(`${customReason || '当前线路不稳定'}，已自动切换至「${nextLine.label}」...`, 3200);
    if (directLineId === nextLine.id) {
      setDirectReloadTick((n) => n + 1);
    } else {
      onUpdatePanePrefs(pane.slotIndex, { preferredLineId: nextLine.id });
    }
    return true;
  };

  const handleProbeStreamOptions = async () => {
    if (useDirectStream) {
      setDirectReloadTick((n) => n + 1);
      return;
    }
    const el = webviewRef.current;
    if (!el || !domReady) {
      showTempHint('页面加载中，请稍候再试');
      return;
    }
    setProbing(true);
    try {
      const rect = el.getBoundingClientRect();
      await window.livehub.wakeWebview(el.getWebContentsId(), rect.width, rect.height);
      await new Promise((r) => window.setTimeout(r, 150));
      el.send('livehub:probe-options');
    } catch {
      // Ignore
    }
    window.setTimeout(() => {
      setProbing(false);
      setStreamOptions((cur) => {
        if (cur.qualities.length === 0 && cur.lines.length === 0) {
          showTempHint('未探测到菜单（未开播或请切「网页」调）');
        }
        return cur;
      });
    }, 1100);
  };


  // ---- Recording -----------------------------------------------------------
  const recordingPaneUid = pane.uid;

  useEffect(() => {
    if (!recording.active) {
      setRecordElapsedMs(0);
      return;
    }
    const tick = () => setRecordElapsedMs(Date.now() - recording.startedAt);
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [recording.active, recording.startedAt]);

  const stopRecordingForPane = useCallback(
    async (reason?: string) => {
      if (!recording.active) return;
      await window.livehub.stopPaneRecording(recordingPaneUid);
      const result = await window.livehub.awaitPaneRecording(recordingPaneUid, 5000);
      setRecording({ active: false, startedAt: 0, stopped: true });
      if (result) {
        const secs = Math.max(0, Math.round(result.durationMs / 1000));
        const mm = Math.floor(secs / 60);
        const ss = secs % 60;
        const stamp = `${mm}:${String(ss).padStart(2, '0')}`;
        // Surface the two things the user cannot infer from the path alone:
        // an interrupted take, and a codec Windows players handle poorly.
        const notes: string[] = [];
        if (result.interrupted) notes.push('录制中断（源已断开）');
        if (result.codec === 'hevc') notes.push('HEVC 编码，建议用 PotPlayer / VLC 播放');
        const suffix = notes.length ? ` · ${notes.join(' · ')}` : '';
        showTempHint(
          reason
            ? `${reason}，已保存 ${stamp} 到 ${result.filePath}${suffix}`
            : `录制已保存（${stamp}）：${result.filePath}${suffix}`,
          7000
        );
      } else {
        showTempHint(reason ? `${reason}，录制已结束` : '录制已结束', 5000);
      }
    },
    [recording.active, recordingPaneUid, showTempHint]
  );

  const handleToggleRecording = useCallback(async () => {
    if (recording.active) {
      await stopRecordingForPane();
      return;
    }
    if (!pane.platform || !isLivePlatform(pane.platform)) {
      showTempHint('当前分屏不是直播平台，无法录制');
      return;
    }
    if (!directStream) {
      showTempHint('画面尚未就绪，暂无法录制');
      return;
    }
    if (!directStream.flvUrl) {
      showTempHint('当前源为 HLS，暂不支持录制');
      return;
    }

    // A pinned quality means the recording must switch the pane to that tier
    // first; 'follow' (or unset) keeps whatever is playing.
    const pinnedQuality =
      recordSettings.qualityMode && recordSettings.qualityMode !== 'follow'
        ? recordSettings.qualityMode
        : undefined;
    if (pinnedQuality && pinnedQuality !== directQualityId) {
      onUpdatePanePrefs(pane.slotIndex, { preferredQualityId: pinnedQuality });
    }

    const res = await window.livehub.startPaneRecording({
      paneUid: recordingPaneUid,
      platform: pane.platform,
      title: pane.title || '未命名',
      url: directStream.flvUrl,
      fallbackUrl: directStream.flvFallbackUrl,
      referer: directStream.referer,
      diskWarnGb: recordSettings.diskWarnGb,
    });
    if (!res.ok) {
      showTempHint(`录制启动失败：${res.error}`, 5000);
      return;
    }
    setRecording({ active: true, startedAt: Date.now(), stopped: false });
    showTempHint('已开始录制该分屏的纯净流');
  }, [
    recording.active,
    stopRecordingForPane,
    pane.platform,
    pane.title,
    directStream,
    recordingPaneUid,
    showTempHint,
  ]);

  // The demuxer only understands FLV. If the player falls back to HLS while a
  // recording is running, stop it explicitly instead of writing garbage.
  const hlsActive = useMemo(() => {
    if (!directStream) return false;
    const hasFlv = Boolean(directStream.flvUrl || directStream.flvFallbackUrl);
    return !hasFlv && Boolean(directStream.hlsUrl);
  }, [directStream]);

  useEffect(() => {
    if (recording.active && hlsActive) {
      void stopRecordingForPane('当前源已切换为 HLS，录制已停止');
    }
  }, [recording.active, hlsActive, stopRecordingForPane]);

  const formatRecordElapsed = (ms: number): string => {
    const total = Math.max(0, Math.floor(ms / 1000));
    const mm = Math.floor(total / 60);
    const ss = total % 60;
    return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  };

  const handleSelectQuality = (labelOrId: string) => {
    if (recording.active) {
      showTempHint('录制中，画质已锁定为开始录制时的画质');
      return;
    }
    const chosen = streamOptions.qualities.find((q) => q.id === labelOrId);
    if (chosen?.locked && !isPlatformLoggedIn && isLivePlatform(pane.platform)) {
      showTempHint(`「${chosen.label}」需登录${platformMeta?.shortName || ''}账号后解锁，正在打开登录...`);
      onLoginPlatform(pane.platform);
      return;
    }
    if (useDirectStream) {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      autoRetryCountRef.current = 0;
      triedLinesRef.current = new Set();
      stableLineIdRef.current = null;
      playingSinceRef.current = null;
      silentReconnectRef.current = false;
      fallbackQualityIdRef.current = null;
      setFallbackResetSeq((s) => s + 1);
      pendingQualityRef.current = chosen
        ? { id: chosen.id, label: chosen.label }
        : { id: labelOrId, label: labelOrId };
      onUpdatePanePrefs(pane.slotIndex, { preferredQualityId: labelOrId });
      if (directQualityId === labelOrId) {
        setDirectReloadTick((n) => n + 1);
      }
      setStreamOptions((prev) => ({
        ...prev,
        qualities: prev.qualities.map((q) => ({ ...q, active: q.id === labelOrId })),
      }));
      return;
    }
    const el = webviewRef.current;
    if (!el || !domReady) return;
    setStreamOptions((prev) => ({
      ...prev,
      qualities: prev.qualities.map((q) => ({ ...q, active: q.id === labelOrId })),
    }));
    try {
      el.send('livehub:select-quality', labelOrId);
    } catch {
      // Ignore
    }
  };

  const handleSelectLine = (labelOrId: string) => {
    if (useDirectStream) {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      autoRetryCountRef.current = 0;
      triedLinesRef.current = new Set([labelOrId]);
      stableLineIdRef.current = labelOrId;
      playingSinceRef.current = null;
      silentReconnectRef.current = false;
      onUpdatePanePrefs(pane.slotIndex, { preferredLineId: labelOrId });
      setStreamOptions((prev) => ({
        ...prev,
        lines: prev.lines.map((l) => ({ ...l, active: l.id === labelOrId })),
      }));
      return;
    }
    const el = webviewRef.current;
    if (!el || !domReady) return;
    setStreamOptions((prev) => ({
      ...prev,
      lines: prev.lines.map((l) => ({ ...l, active: l.id === labelOrId })),
    }));
    try {
      el.send('livehub:select-line', labelOrId);
    } catch {
      // Ignore
    }
  };

  const activeQualityValue =
    streamOptions.qualities.find((q) => q.active)?.id ??
    streamOptions.qualities[0]?.id ??
    '';
  const activeLineValue =
    streamOptions.lines.find((l) => l.active)?.id ??
    streamOptions.lines[0]?.id ??
    '';

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);

    // 面板换位（application/x-livehub-pane）不在这里处理：指针悬停在 <webview>
    // 上时 drop 进的是访客进程，这个 handler 根本收不到。落点统一由 SplitGrid 的
    // .pane-drag-shield 接（见其中的 slotAtPoint）。这里只负责"拖一个主播进来"。

    const channelRaw = e.dataTransfer.getData('application/x-livehub-channel');
    if (channelRaw) {
      try {
        const ch = JSON.parse(channelRaw) as Channel;
        onLoadChannelInPane(pane.slotIndex, ch);
      } catch {
        // Ignore invalid payload
      }
    }
  };

  const handleWebAddressSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = webAddressInput.trim();
    if (!raw) return;
    const normalized =
      normalizeWebUrl(raw) ?? `https://www.baidu.com/s?wd=${encodeURIComponent(raw)}`;
    setWebCurrentUrl(normalized);
    setWebAddressInput(normalized);
    const el = webviewRef.current;
    if (el && domReady) {
      try {
        void el.loadURL(normalized).catch(() => {});
      } catch {
        // Fallback to reloading slot url
        onLoadUrlInPane(pane.slotIndex, normalized, undefined, pane.channelId, 'web');
      }
    } else {
      onLoadUrlInPane(pane.slotIndex, normalized, undefined, pane.channelId, 'web');
    }
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  };

  const handleWebGoBack = () => {
    const el = webviewRef.current;
    if (el && domReady && el.canGoBack?.()) {
      try {
        el.goBack();
      } catch {
        // Ignore
      }
    }
  };

  const handleWebGoForward = () => {
    const el = webviewRef.current;
    if (el && domReady && el.canGoForward?.()) {
      try {
        el.goForward();
      } catch {
        // Ignore
      }
    }
  };

  const compactWebBar = paneWidth === 0 || paneWidth < 820;
  const ultraCompactWebBar = paneWidth === 0 || paneWidth < 600;
  const microCompactWebBar = paneWidth > 0 && paneWidth < 420;
  const nanoCompactWebBar = paneWidth > 0 && paneWidth < 290;
  const compactStageWebBar = isDockInteractiveSwitch && (paneWidth === 0 || paneWidth < 380);

  const handleStepWebZoom = (delta: number) => {
    const next = Math.max(0.35, Math.min(1.5, Math.round((effectiveWebZoom + delta) * 20) / 20));
    onUpdatePanePrefs(pane.slotIndex, { webZoom: next });
  };

  const handleResetOrCycleWebZoom = () => {
    if (ultraCompactWebBar) {
      // Compact mode (step buttons hidden): cycle auto -> 50% -> 75% -> 100% -> auto
      if (webZoomSetting === 'auto') {
        onUpdatePanePrefs(pane.slotIndex, { webZoom: 0.5 });
      } else if (webZoomSetting < 0.72) {
        onUpdatePanePrefs(pane.slotIndex, { webZoom: 0.75 });
      } else if (webZoomSetting < 0.98) {
        onUpdatePanePrefs(pane.slotIndex, { webZoom: 1 });
      } else {
        onUpdatePanePrefs(pane.slotIndex, { webZoom: 'auto' });
      }
      return;
    }
    onUpdatePanePrefs(pane.slotIndex, { webZoom: webZoomSetting === 'auto' ? 1 : 'auto' });
  };

  const handleToggleWebUaMode = () => {
    const nextMode: WebUserAgentMode = webUaMode === 'desktop' ? 'mobile' : 'desktop';
    const currentHref = webCurrentUrl || pane.url || '';
    const adaptedHref = adaptUrlForUaMode(currentHref, nextMode, pane.url);
    if (adaptedHref && pane.url) {
      setWebUaResume({ baseUrl: pane.url, targetUrl: adaptedHref });
      setWebCurrentUrl(adaptedHref);
      setWebAddressInput(adaptedHref);
    }
    lastAppliedZoomRef.current = null;
    setDomReady(false);
    setIsLoading(true);
    onUpdatePanePrefs(pane.slotIndex, {
      webUserAgentMode: nextMode,
      webZoom: 'auto',
    });
  };

  const handleOpenWebExternal = () => {
    const target = webCurrentUrl || pane.url;
    if (target && typeof window.livehub?.openExternalUrl === 'function') {
      void window.livehub.openExternalUrl(target);
    }
  };

  const resolvedWebSrc =
    pane.url && webUaResume && webUaResume.baseUrl === pane.url
      ? webUaResume.targetUrl
      : pane.url || '';

  const livePlatformForAuth: PlatformId | null = isLivePlatform(pane.platform)
    ? pane.platform
    : webCookiePlatform;

  const handleMakeMain = () => {
    if (stageRole === 'dock') onPromoteStageMain?.(pane.slotIndex);
    else onSwapPanes(pane.slotIndex, 0);
  };
  const showMakeMain = isDockInteractiveSwitch || (!stageRole && pane.slotIndex > 0 && !isMaximized);
  const hasInteractiveStatus = isCastSuspended || (!isLoading && (
    (useDirectStream && (!directStream?.ok || Boolean(directPlayError))) ||
    (isWebPane && Boolean(webLoadError))
  ));
  const stageDockSwitchOverlay = isDockInteractiveSwitch && !hasInteractiveStatus && (
    <div
      className="stage-dock-switch-overlay"
      role="button"
      tabIndex={0}
      aria-label={`将 ${pane.title} 切为主屏`}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onPromoteStageMain?.(pane.slotIndex);
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) onPromoteStageMain?.(pane.slotIndex);
      }}
    >
      <span className="stage-dock-pill" aria-hidden="true"><ArrowUpLeft size={13} /> 切为主屏</span>
      <span className="stage-dock-caption" aria-hidden="true">
        {platformMeta && (
          <span className="platform-badge" style={{ color: platformMeta.color, background: platformMeta.bgTint }}>
            {platformMeta.shortName}
          </span>
        )}
        <span className="stage-dock-title">{pane.title}</span>
        <span className="stage-dock-audio" title={effectiveMuted ? '已静音' : '声音已开启'}>
          {effectiveMuted ? <VolumeX size={13} /> : <Volume2 size={13} />}
        </span>
      </span>
    </div>
  );

  const hasDirectMiniVideo = Boolean(
    pane.url && useDirectStream && directStream?.ok && !directPlayError && !isCastSuspended
  );

  return (
    <div
      ref={paneWrapperRef}
      className={`pane-wrapper ${isActive ? 'active-pane' : ''} ${!pane.url ? 'empty' : ''} ${
        isWebPane ? 'is-web-pane' : ''
      } ${dragOver ? 'drag-over' : ''} ${isDropTarget ? 'is-drop-target' : ''} ${
        isMaximized ? 'is-maximized' : ''
      } ${isHiddenByMaximize ? 'is-hidden-by-max' : ''} ${
        isMiniTarget ? 'is-mini-target' : ''
      } ${isHiddenByMini ? 'is-hidden-by-mini' : ''
      } ${isPlayerFullscreen ? 'is-player-fullscreen' : ''} ${stageRole ? `is-stage-${stageRole}` : ''}`}
      data-pane-slot={pane.slotIndex}
      style={{
        ...(compactDock && stageDockColumn ? { gridColumn: stageDockColumn } : null),
        ...(gridOrder === undefined ? null : { order: gridOrder }),
      }}
      onMouseDown={() => onSelectPane(pane.slotIndex)}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
    >
      {isMiniTarget && !hasDirectMiniVideo && onExitMiniMode && onToggleMiniAlwaysOnTop && (
        <MiniWindowControls
          variant="web"
          width={paneWidth || (typeof window !== 'undefined' ? window.innerWidth : 480)}
          title={pane.title}
          platform={pane.platform}
          alwaysOnTop={miniAlwaysOnTop}
          muted={effectiveMuted}
          switchablePanes={miniSwitchablePanes}
          currentSlotIndex={pane.slotIndex}
          onExitMiniMode={onExitMiniMode}
          onToggleAlwaysOnTop={onToggleMiniAlwaysOnTop}
          onToggleMute={() => (onMiniToggleMute ? onMiniToggleMute() : onToggleMute(pane.slotIndex))}
          onReload={handleReload}
          onSwitchSlot={onSwitchMiniSlot}
        />
      )}
      {isWebPane ? (
        <div
          className={`pane-toolbar web-docked-bar ${compactWebBar ? 'is-compact' : ''} ${
            ultraCompactWebBar ? 'is-ultra-compact' : ''
          } ${microCompactWebBar ? 'is-micro-compact' : ''} ${
            nanoCompactWebBar ? 'is-nano-compact' : ''
          }`}
          onMouseDown={isDockInteractiveSwitch ? (e) => e.stopPropagation() : undefined}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="web-bar-left">
            <div
              className="pane-drag-handle web-drag-handle"
              draggable={!isMaximized}
              onDragStart={(e) => {
                if (isMaximized) return;
                e.dataTransfer.setData('application/x-livehub-pane', String(pane.slotIndex));
                e.dataTransfer.effectAllowed = 'move';
              }}
              onDoubleClick={(e) => {
                if (!canMaximize) return;
                e.stopPropagation();
                onToggleMaximize(pane.slotIndex);
              }}
              title={
                canMaximize
                  ? '拖拽与其他分屏互换位置，双击临时放大/还原'
                  : '拖拽与其他分屏互换位置'
              }
            >
              <GripVertical size={13} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
              {!ultraCompactWebBar && platformMeta && (
                <span
                  className="platform-badge"
                  style={{ color: platformMeta.color, background: platformMeta.bgTint }}
                >
                  {platformMeta.shortName}
                </span>
              )}
            </div>

            {(!nanoCompactWebBar || webCanGoBack) && (
              <button
                className="pane-btn web-icon-btn"
                onClick={handleWebGoBack}
                disabled={!webCanGoBack}
                title="后退"
              >
                <ArrowLeft size={12} />
              </button>
            )}
            {!microCompactWebBar && (
              <button
                className="pane-btn web-icon-btn"
                onClick={handleWebGoForward}
                disabled={!webCanGoForward}
                title="前进"
              >
                <ArrowRight size={12} />
              </button>
            )}
            <button
              className="pane-btn web-icon-btn"
              onClick={handleReload}
              title="刷新网页 (R)"
            >
              <RefreshCw size={12} className={isLoading ? 'spin-icon' : ''} />
            </button>
          </div>

          <form className="web-address-form" onSubmit={handleWebAddressSubmit}>
            <Globe size={12} className="web-address-icon" />
            <input
              className="web-url-input"
              value={webAddressFocused ? webAddressInput : formatWebUrlLabel(webCurrentUrl || pane.url || '')}
              onFocus={(e) => {
                setWebAddressFocused(true);
                setWebAddressInput(webCurrentUrl || pane.url || '');
                window.setTimeout(() => e.target.select(), 0);
              }}
              onBlur={() => {
                setWebAddressFocused(false);
                setWebAddressInput(webCurrentUrl || pane.url || '');
              }}
              onChange={(e) => setWebAddressInput(e.target.value)}
              placeholder="输入网址或关键词回车跳转..."
              title={webCurrentUrl || pane.url || ''}
            />
          </form>

          <div className="web-bar-right">
            {livePlatformForAuth && !effectivePlatformLoggedIn && !nanoCompactWebBar && (
              <button
                className={`pane-btn login-hint ${compactWebBar ? 'web-icon-btn' : ''}`}
                onClick={() => onLoginPlatform(livePlatformForAuth)}
                title={`点击登录${PLATFORMS[livePlatformForAuth].name}，Cookie 将自动同步至此网页`}
              >
                <KeyRound size={12} />
                {!compactWebBar && <span>登录同步</span>}
              </button>
            )}

            {!compactStageWebBar && (
              <div className="web-zoom-group">
                {!ultraCompactWebBar && (
                  <button
                    className="pane-btn web-icon-btn"
                    onClick={() => handleStepWebZoom(-0.1)}
                    disabled={effectiveWebZoom <= 0.35}
                    title="缩小网页显示比例"
                  >
                    <ZoomOut size={12} />
                  </button>
                )}
                <button
                  className={`pane-btn web-zoom-pill ${webZoomSetting === 'auto' ? 'is-auto' : ''}`}
                  onClick={handleResetOrCycleWebZoom}
                  title={
                    ultraCompactWebBar
                      ? webZoomSetting === 'auto'
                        ? `当前宽度自适应 (${Math.round(effectiveWebZoom * 100)}%)，点击循环切换 50% / 75% / 100% / 自适应`
                        : `当前手动缩放 ${Math.round(effectiveWebZoom * 100)}%，点击循环切换或恢复自适应`
                      : webZoomSetting === 'auto'
                        ? `当前已开启宽度自适应缩放 (${Math.round(effectiveWebZoom * 100)}%)，点击切换 100%`
                        : `当前手动缩放 ${Math.round(effectiveWebZoom * 100)}%，点击恢复宽度自适应`
                  }
                >
                  <span>
                    {webZoomSetting === 'auto'
                      ? `${ultraCompactWebBar ? '' : '适配 '}${Math.round(effectiveWebZoom * 100)}%`
                      : `${Math.round(effectiveWebZoom * 100)}%`}
                  </span>
                </button>
                {!ultraCompactWebBar && (
                  <button
                    className="pane-btn web-icon-btn"
                    onClick={() => handleStepWebZoom(0.1)}
                    disabled={effectiveWebZoom >= 1.5}
                    title="放大网页显示比例"
                  >
                    <ZoomIn size={12} />
                  </button>
                )}
              </div>
            )}

            {freeWebDetectedLiveRoom && !compactStageWebBar && (
              <button
                className="pane-btn direct-badge"
                onClick={() =>
                  onLoadUrlInPane(
                    pane.slotIndex,
                    freeWebDetectedLiveRoom.url,
                    undefined,
                    null,
                    freeWebDetectedLiveRoom.platform,
                    'pure'
                  )
                }
                title="检测到当前页面为直播间，点击一键切换为纯净无广告直连拉流"
              >
                <Zap size={11} />
                {!microCompactWebBar && <span>切直连</span>}
              </button>
            )}

            {!compactStageWebBar && (
              <button
                className={`pane-btn ${compactWebBar ? 'web-icon-btn' : ''} ${
                  webUaMode === 'mobile' ? 'web-ua-mobile' : ''
                }`}
                onClick={handleToggleWebUaMode}
                title={
                  webUaMode === 'mobile'
                    ? '当前：手机版排版（适合窄屏刷B站/微博），点击切回桌面版'
                    : '当前：桌面版排版，点击切换手机版以适配窄屏'
                }
              >
                {webUaMode === 'mobile' ? <Smartphone size={12} /> : <Monitor size={12} />}
                {!compactWebBar && <span>{webUaMode === 'mobile' ? '手机' : '桌面'}</span>}
              </button>
            )}

            {(!microCompactWebBar || isDockInteractiveSwitch) && (
              <button
                className={`pane-btn ${compactWebBar ? 'web-icon-btn' : ''} ${
                  isSolo ? 'solo-active' : ''
                }`}
                onClick={() => onToggleSolo(pane.slotIndex)}
                title={isSolo ? '取消独听' : `独听此网页（快捷键 ${pane.slotIndex + 1}）`}
              >
                <Headphones size={12} />
                {!compactWebBar && <span>{isSolo ? '独听中' : '独听'}</span>}
              </button>
            )}

            <button
              className={`pane-btn web-icon-btn ${effectiveMuted ? 'muted-active' : ''}`}
              onClick={() => onToggleMute(pane.slotIndex)}
              title={effectiveMuted ? '取消静音 (M)' : '静音此网页 (M)'}
            >
              {effectiveMuted ? <VolumeX size={12} /> : <Volume2 size={12} />}
            </button>

            {onEnterMiniMode && !isMiniTarget && (
              <button
                className="pane-btn web-icon-btn"
                onClick={() => onEnterMiniMode(pane.slotIndex)}
                title="小窗播放 (P)"
                aria-label="小窗播放"
              >
                <PictureInPicture2 size={12} />
              </button>
            )}

            {canMaximize && (
              <button
                className={`pane-btn web-icon-btn ${isMaximized ? 'solo-active' : ''}`}
                onClick={() => onToggleMaximize(pane.slotIndex)}
                title={isMaximized ? '还原分屏布局 (Esc)' : '临时单屏放大'}
              >
                {isMaximized ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              </button>
            )}

            {showMakeMain && (isDockInteractiveSwitch || !ultraCompactWebBar) && (
              <button
                className="pane-btn web-icon-btn"
                onClick={handleMakeMain}
                title={isDockInteractiveSwitch ? '切为主屏' : '切为主屏（与 1 号画面互换）'}
              >
                <ArrowUpLeft size={12} />
              </button>
            )}

            {!ultraCompactWebBar && (
              <button
                className="pane-btn web-icon-btn"
                onClick={handleOpenWebExternal}
                title="在系统默认浏览器中打开当前网址"
              >
                <ExternalLink size={12} />
              </button>
            )}

            <button
              className="pane-btn web-icon-btn"
              onClick={() => onClearPane(pane.slotIndex)}
              title="关闭此画面"
            >
              <X size={12} />
            </button>
          </div>
        </div>
      ) : (
        <div
          className={`pane-toolbar ${isSolo || isMaximized ? 'pinned-bar' : ''}`}
          onMouseDown={isDockInteractiveSwitch ? (e) => e.stopPropagation() : undefined}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="pane-toolbar-left">
            <div
              className="pane-drag-handle"
              draggable={!isMaximized}
              onDragStart={(e) => {
                if (isMaximized) return;
                e.dataTransfer.setData('application/x-livehub-pane', String(pane.slotIndex));
                e.dataTransfer.effectAllowed = 'move';
              }}
              onDoubleClick={(e) => {
                if (!canMaximize) return;
                e.stopPropagation();
                onToggleMaximize(pane.slotIndex);
              }}
              title={
                canMaximize
                  ? '拖拽互换位置，双击标题栏临时放大/还原分屏'
                  : '拖拽与其他分屏互换位置'
              }
            >
              <GripVertical size={13} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
              {platformMeta && (
                <span
                  className="platform-badge"
                  style={{ color: platformMeta.color, background: platformMeta.bgTint }}
                >
                  {platformMeta.shortName}
                </span>
              )}
              <span className="pane-title">
                {pane.url ? pane.title : `画面 ${pane.slotIndex + 1}（空闲）`}
              </span>
              {isCastTarget && (
                <button
                  type="button"
                  className="pane-cast-pill"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenCastModal?.();
                  }}
                  title="该画面已绑定电视大屏投屏，点击管理"
                >
                  <Tv size={11} />
                  <span>{isCastSuspended ? '大屏省流' : 'TV 投屏'}</span>
                </button>
              )}
            </div>
          </div>

          <div className="pane-toolbar-right">
            {channelOptions.length > 0 && (
              <select
                className="pane-btn pane-channel-select"
                value={pane.channelId ?? ''}
                onChange={(e) => {
                  if (e.target.value) {
                    onSelectChannelId(pane.slotIndex, e.target.value);
                  }
                }}
                title="快速切换收藏主播或网页"
              >
                <option value="" disabled>
                  切换收藏
                </option>
                {channelOptions.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    [{getChannelPlatformMeta(ch.platform).shortName}] {ch.name}
                  </option>
                ))}
              </select>
            )}

            {pane.url && isLivePlatform(pane.platform) && (
              <button
                className={`pane-btn record-btn ${recording.active ? 'is-recording' : ''}`}
                onClick={() => void handleToggleRecording()}
                title={
                  recording.active
                    ? `停止录制（已录 ${formatRecordElapsed(recordElapsedMs)}）`
                    : '开始录制该分屏的纯净流（原样保存为 MP4）'
                }
                aria-pressed={recording.active}
              >
                {recording.active ? <Square size={12} /> : <Circle size={12} />}
                <span>
                  {recording.active
                    ? `停止录制 ${formatRecordElapsed(recordElapsedMs)}`
                    : '开始录制'}
                </span>
              </button>
            )}

            {pane.url && (
              <>
                {livePlatformForAuth && !isPlatformLoggedIn && (
                  <button
                    className="pane-btn login-hint"
                    onClick={() => onLoginPlatform(livePlatformForAuth)}
                    title={
                      livePlatformForAuth === 'xiaohongshu'
                        ? '当前未登录小红书，点击登录可同步直播广场关注列表与网页评论互动'
                        : `当前未登录${PLATFORMS[livePlatformForAuth].name}，点击扫码登录解锁蓝光/原画高画质`
                    }
                  >
                    <KeyRound size={12} />
                    <span>
                      {livePlatformForAuth === 'xiaohongshu' ? '登录看关注' : '登录解锁蓝光'}
                    </span>
                  </button>
                )}

                {roomDelayKey && requestedDelayKey && (
                  <div
                    className="pane-delay-control"
                    onBlur={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget)) setDelayEditorRoom(null);
                    }}
                  >
                    <button
                      ref={delayButtonRef}
                      type="button"
                      className="pane-btn"
                      aria-expanded={delayEditorRoom === requestedDelayKey}
                      aria-keyshortcuts="D"
                      aria-label={`延迟 ${playbackDelaySeconds} 秒`}
                      title={`播放延迟 ${playbackDelaySeconds} 秒（D）`}
                      onClick={() => setDelayEditorRoom((current) => current === requestedDelayKey ? null : requestedDelayKey)}
                    >
                      <Clock3 size={12} />
                      <span>延迟 {playbackDelaySeconds} 秒</span>
                    </button>
                    {delayEditorRoom === requestedDelayKey && (
                      <form
                        className="pane-delay-editor"
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            delayButtonRef.current?.focus();
                            setDelayEditorRoom(null);
                          }
                        }}
                        onSubmit={(e) => {
                          e.preventDefault();
                          const value = new FormData(e.currentTarget).get('seconds');
                          if (typeof value === 'string' && value !== '') {
                            onChangeRoomPlaybackDelay({
                              roomKey: roomDelayKey,
                              seconds: Number(value),
                              aliasKey: delayAliasKey,
                            });
                          }
                          delayButtonRef.current?.focus();
                          setDelayEditorRoom(null);
                        }}
                      >
                        <label>
                          额外延迟（秒）
                          <input
                            name="seconds"
                            type="number"
                            inputMode="numeric"
                            min={0}
                            max={MAX_ROOM_PLAYBACK_DELAY_SECONDS}
                            step={1}
                            required
                            autoFocus
                            defaultValue={playbackDelaySeconds}
                            onFocus={(e) => e.currentTarget.select()}
                          />
                        </label>
                        <button type="submit" className="pane-btn">确定</button>
                      </form>
                    )}
                  </div>
                )}

                {streamOptions.qualities.length > 0 ? (
                  <select
                    className="pane-btn pane-select"
                    value={activeQualityValue}
                    onChange={(e) => handleSelectQuality(e.target.value)}
                    title="切换直播画质（原画 / 蓝光 / 超清 / 高清）"
                  >
                    {streamOptions.qualities.map((q) => (
                      <option key={q.id} value={q.id}>
                        画质: {q.label}{q.locked ? ' (需登录)' : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <button
                    className="pane-btn"
                    onClick={() => void handleProbeStreamOptions()}
                    title="探测当前播放器画质与线路选项"
                  >
                    <SlidersHorizontal size={12} />
                    <span>{probing ? '探测中...' : '画质/线路'}</span>
                  </button>
                )}

                {streamOptions.lines.length > 0 && (
                  <select
                    className="pane-btn pane-select"
                    value={activeLineValue}
                    onChange={(e) => handleSelectLine(e.target.value)}
                    title="切换 CDN 播放线路"
                  >
                    {streamOptions.lines.map((l) => (
                      <option key={l.id} value={l.id}>
                        线路: {l.label}
                      </option>
                    ))}
                  </select>
                )}

                {(streamOptions.qualities.length > 0 || streamOptions.lines.length > 0) && (
                  <button
                    className="pane-btn hud-optional"
                    onClick={() => void handleProbeStreamOptions()}
                    title="重新探测画质与线路"
                  >
                    <SlidersHorizontal size={12} />
                  </button>
                )}

                {paneHint && (
                  <span className="pane-btn login-hint" style={{ pointerEvents: 'none' }}>
                    {paneHint}
                  </span>
                )}

                <button
                  className={`pane-btn stage-dock-control ${isSolo ? 'solo-active' : ''}`}
                  onClick={() => onToggleSolo(pane.slotIndex)}
                  title={isSolo ? '取消独听' : `独听（快捷键 ${pane.slotIndex + 1}）`}
                >
                  <Headphones size={12} />
                  <span>{isSolo ? '独听中' : '独听'}</span>
                </button>

                <button
                  className={`pane-btn stage-dock-control ${effectiveMuted ? 'muted-active' : ''}`}
                  onClick={() => onToggleMute(pane.slotIndex)}
                  title={effectiveMuted ? '取消静音 (M)' : '静音此画面 (M)'}
                >
                  {effectiveMuted ? <VolumeX size={12} /> : <Volume2 size={12} />}
                </button>

                {useDirectStream && directStats && (
                  <span
                    className="pane-btn direct-badge"
                    title={
                      directStats.resolution
                        ? `极速直连 ${directStats.protocol} · 分辨率 ${directStats.resolution}`
                        : `极速直连 ${directStats.protocol}`
                    }
                  >
                    <Zap size={11} />
                    <span>
                      {directStats.protocol}
                      {directStats.latencySec !== null ? ` ${directStats.latencySec}s` : ''}
                    </span>
                  </span>
                )}

                {activeNavigatedGuestRoom && onBookmarkFromPane && (
                  <button
                    className="pane-btn"
                    disabled={bookmarkingRoom}
                    onClick={() => void handleBookmarkNavigatedRoom()}
                    title="收藏当前进入的直播间（同主播会自动续接更新）"
                  >
                    <Plus size={12} />
                    <span>{bookmarkingRoom ? '收藏中' : '收藏'}</span>
                  </button>
                )}

                {activeNavigatedGuestRoom ? (
                  <button
                    className="pane-btn mode-full"
                    onClick={() =>
                      onLoadUrlInPane(
                        pane.slotIndex,
                        activeNavigatedGuestRoom.url,
                        liveGuestTitleRef.current || undefined,
                        null,
                        activeNavigatedGuestRoom.platform,
                        'pure'
                      )
                    }
                    title="将当前打开的直播间切换为极速纯净直连播放"
                  >
                    <Zap size={12} />
                    <span>切直连</span>
                  </button>
                ) : isPlazaPane ? (
                  <span
                    className="pane-btn direct-badge"
                    style={{ pointerEvents: 'none' }}
                    title="当前在直播广场，点击任意直播卡片进入房间后即可一键切纯净直连或收藏"
                  >
                    <Globe size={11} />
                    <span>广场</span>
                  </span>
                ) : (
                  <button
                    className={`pane-btn ${pane.mode === 'full' ? 'mode-full' : ''}`}
                    onClick={() =>
                      onToggleMode(pane.slotIndex, pane.mode === 'pure' ? 'full' : 'pure')
                    }
                    title="切换极速直连（超低延迟无广告） / 完整网页模式（发弹幕、看重播）"
                  >
                    {pane.mode === 'pure' ? <Zap size={12} /> : <Globe size={12} />}
                    <span>{pane.mode === 'pure' ? '直连' : '网页'}</span>
                  </button>
                )}

                {onEnterMiniMode && !isMiniTarget && !isCastSuspended && (
                  <button
                    className="pane-btn stage-dock-control"
                    onClick={() => onEnterMiniMode(pane.slotIndex)}
                    title="小窗播放 (P)"
                    aria-label="小窗播放"
                  >
                    <PictureInPicture2 size={12} />
                  </button>
                )}

                {canMaximize && (
                  <button
                    className={`pane-btn stage-dock-control ${isMaximized ? 'solo-active' : ''}`}
                    onClick={() => onToggleMaximize(pane.slotIndex)}
                    title={isMaximized ? '还原分屏布局 (Esc)' : '临时单屏放大（不破坏当前分屏布局）'}
                  >
                    {isMaximized ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
                  </button>
                )}

                {showMakeMain && (
                  <button
                    className={`pane-btn ${isDockInteractiveSwitch ? 'stage-dock-control' : 'hud-optional'}`}
                    onClick={handleMakeMain}
                    title={isDockInteractiveSwitch ? '切为主屏' : '切为主屏（与 1 号主画面互换）'}
                  >
                    <ArrowUpLeft size={12} />
                  </button>
                )}

                <button className="pane-btn stage-dock-control" onClick={handleReload} title="刷新该直播间 (R)">
                  <RefreshCw size={12} />
                </button>

                <button
                  className="pane-btn stage-dock-control"
                  onClick={() => onClearPane(pane.slotIndex)}
                  title="关闭此画面"
                >
                  <X size={12} />
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {pane.url && useDirectStream ? (
        <div
          className="direct-stage"
          onPauseCapture={(e) => {
            if (e.target instanceof HTMLVideoElement) {
              if (directHeartbeatWatchdogRef.current !== null) {
                window.clearTimeout(directHeartbeatWatchdogRef.current);
                directHeartbeatWatchdogRef.current = null;
              }
              isMediaActivelyPlayingRef.current = false;
              syncWatchTrackerRef.current();
            }
          }}
          onEndedCapture={(e) => {
            if (e.target instanceof HTMLVideoElement) {
              if (directHeartbeatWatchdogRef.current !== null) {
                window.clearTimeout(directHeartbeatWatchdogRef.current);
                directHeartbeatWatchdogRef.current = null;
              }
              isMediaActivelyPlayingRef.current = false;
              syncWatchTrackerRef.current();
            }
          }}
        >
          {directStream?.ok && !directPlayError ? (
            <DirectPlayer
              slotIndex={pane.slotIndex}
              compactDock={compactDock}
              platform={parsedTarget?.platform}
              roomId={parsedTarget?.roomId}
              anchorName={directStream.anchorName}
              roomTitle={directStream.title}
              avatarUrl={directStream.avatarUrl}
              coverUrl={directStream.coverUrl}
              isPlatformLoggedIn={isPlatformLoggedIn}
              danmakuAuth={parsedTarget && isLivePlatform(parsedTarget.platform)
                ? authStatus[parsedTarget.platform].danmakuAuth
                : undefined}
              streamKey={parsedTarget ? `${parsedTarget.platform}:${parsedTarget.roomId}` : pane.url || ''}
              playbackDelaySeconds={playbackDelaySeconds}
              flvUrl={directStream.flvUrl}
              flvFallbackUrl={directStream.flvFallbackUrl}
              hlsUrl={directStream.hlsUrl}
              muted={effectiveMuted}
              volume={paneVolume}
              volumeNormalize={volumeNormalize}
              fitMode={paneFitMode}
              isObscured={isObscured}
              isPriorityPane={isMiniTarget || isActive || isMaximized || isPlayerFullscreen || !canMaximize}
              suspended={Boolean(hiddenSuspended || isCastSuspended)}
              reloadToken={directStreamSeq}
              fallbackResetToken={fallbackResetSeq}
              danmakuEnabled={localDanmakuOn}
              danmakuArea={danmakuArea}
              danmakuOpacity={danmakuOpacity}
              danmakuFontSize={danmakuFontSize}
              danmakuSpeed={danmakuSpeed}
              danmakuMode={danmakuMode}
              danmakuBlockKeywords={danmakuBlockKeywords}
              danmakuShowSuperChat={danmakuShowSuperChat}
              danmakuStatus={danmakuStatus}
              onLoginPlatform={onLoginPlatform}
              onSwitchToWebMode={() => onToggleMode(pane.slotIndex, 'full')}
              onReconnectDanmaku={() => {
                if (parsedTarget && typeof window.livehub?.startDanmaku === 'function') {
                  void window.livehub.startDanmaku(
                    pane.slotIndex,
                    parsedTarget.platform,
                    parsedTarget.roomId,
                    true
                  );
                }
              }}
              onChangeVolume={(vol) =>
                isMiniTarget && onMiniChangeVolume
                  ? onMiniChangeVolume(vol)
                  : onUpdatePanePrefs(pane.slotIndex, { volume: vol })
              }
              onToggleFitMode={() =>
                onUpdatePanePrefs(pane.slotIndex, {
                  fitMode: paneFitMode === 'contain' ? 'cover' : 'contain',
                })
              }
              onToggleDanmaku={() =>
                onUpdatePanePrefs(pane.slotIndex, { danmakuEnabled: !localDanmakuOn })
              }
              onChangeDanmakuArea={onChangeDanmakuArea}
              onChangeDanmakuOpacity={onChangeDanmakuOpacity}
              onChangeDanmakuFontSize={onChangeDanmakuFontSize}
              onChangeDanmakuSpeed={onChangeDanmakuSpeed}
              onChangeDanmakuMode={onChangeDanmakuMode}
              onChangeDanmakuBlockKeywords={onChangeDanmakuBlockKeywords}
              onChangeDanmakuShowSuperChat={onChangeDanmakuShowSuperChat}
              onToggleMute={() =>
                isMiniTarget && onMiniToggleMute
                  ? onMiniToggleMute()
                  : onToggleMute(pane.slotIndex)
              }
              onReload={handleReload}
              isFullscreen={isPlayerFullscreen}
              onToggleFullscreen={() => onToggleFullscreen(pane.slotIndex)}
              miniMode={isMiniTarget}
              miniAlwaysOnTop={miniAlwaysOnTop}
              miniSwitchablePanes={miniSwitchablePanes}
              miniQualities={streamOptions.qualities}
              miniActiveQualityId={activeQualityValue}
              renderMiniTopBar={
                isMiniTarget && onExitMiniMode && onToggleMiniAlwaysOnTop
                  ? ({ width, idleHidden, onControlsHoverChange }) => (
                      <MiniWindowControls
                        variant="direct"
                        width={width}
                        title={pane.title || directStream.anchorName || directStream.title || `画面 ${pane.slotIndex + 1}`}
                        platform={parsedTarget?.platform ?? pane.platform}
                        alwaysOnTop={miniAlwaysOnTop}
                        idleHidden={idleHidden}
                        currentSlotIndex={pane.slotIndex}
                        onExitMiniMode={onExitMiniMode}
                        onToggleAlwaysOnTop={onToggleMiniAlwaysOnTop}
                        onControlsHoverChange={onControlsHoverChange}
                      />
                    )
                  : undefined
              }
              onEnterMiniMode={
                onEnterMiniMode && !isCastSuspended
                  ? () => onEnterMiniMode(pane.slotIndex)
                  : undefined
              }
              onExitMiniMode={onExitMiniMode}
              onToggleMiniAlwaysOnTop={onToggleMiniAlwaysOnTop}
              onSwitchMiniSlot={onSwitchMiniSlot}
              onSelectMiniQuality={handleSelectQuality}
              onFlvFallback={() => {
                // Swapping quality mid-take changes the stream url underneath
                // the recorder; the user picked the current quality, so keep
                // it and say why the fallback did not happen.
                if (recording.active) {
                  showTempHint('录制中，已保持当前画质；停止录制后可自动切换兼容画质', 4000);
                  return;
                }
                const fbId = directStream.flvFallbackQualityId;
                if (fbId && streamOptions.qualities.some((q) => q.id === fbId)) {
                  fallbackQualityIdRef.current = fbId;
                  const fbLabel =
                    streamOptions.qualities.find((q) => q.id === fbId)?.label || fbId;
                  setStreamOptions((prev) => ({
                    ...prev,
                    qualities: prev.qualities.map((q) => ({ ...q, active: q.id === fbId })),
                  }));
                  showTempHint(`当前硬解异常，已自动切换兼容画质「${fbLabel}」`, 3200);
                } else {
                  showTempHint('当前硬解异常，已自动切换兼容 H.264 流', 3000);
                }
              }}
              onAutoReconnect={(reason) => {
                if (directHeartbeatWatchdogRef.current !== null) {
                  window.clearTimeout(directHeartbeatWatchdogRef.current);
                  directHeartbeatWatchdogRef.current = null;
                }
                isMediaActivelyPlayingRef.current = false;
                syncWatchTrackerRef.current();
                if (reason === 'resume-from-pause') {
                  if (retryTimerRef.current !== null) {
                    window.clearTimeout(retryTimerRef.current);
                    retryTimerRef.current = null;
                  }
                  silentReconnectRef.current = true;
                  setDirectPlayError(null);
                  setDirectReloadTick((n) => n + 1);
                  return;
                }
                if (retryTimerRef.current !== null) return;
                playingSinceRef.current = null;
                const now = Date.now();
                // Routine long-playback CDN EOF or signed URL expiry on a previously stable stream
                // should refresh the current fast line immediately without falsely blaming the CDN line
                const isRoutineRefresh =
                  reason === 'flv-eof' || reason === 'flv-error' || reason === 'hls-expired';
                const isHardDisconnect =
                  reason === 'early-eof' || reason === 'startup-timeout' || reason === 'stall-watchdog';
                recentFailTimestampsRef.current = [
                  ...recentFailTimestampsRef.current.filter((ts) => now - ts < 45000),
                  now,
                ];
                const recentDisconnectCount = recentFailTimestampsRef.current.length;

                // Immediately switch to fallback CDN line if:
                // 1) Current line failed during startup or closed within <6s ('early-eof' / 'startup-timeout'), OR
                // 2) Current line disconnected/stalled >= 2 times within 45s (even if it briefly played a few frames in between), OR
                // 3) Consecutive autoRetryCount >= 2
                if (
                  (reason === 'early-eof' ||
                    reason === 'startup-timeout' ||
                    (isHardDisconnect && recentDisconnectCount >= 2) ||
                    recentDisconnectCount >= 3 ||
                    autoRetryCountRef.current >= 2) &&
                  trySwitchFallbackLine(
                    reason === 'startup-timeout'
                      ? '当前线路响应超时'
                      : reason === 'early-eof'
                        ? '当前线路连接中断'
                        : '当前线路频繁波动'
                  )
                ) {
                  autoRetryCountRef.current = 0;
                  setDirectPlayError(null);
                  return;
                }
                if (autoRetryCountRef.current >= 4) {
                  setDirectPlayError('直播流长时间无响应，正在后台等待自动恢复（也可点击立即重试）');
                  setIsLoading(false);
                  return;
                }
                autoRetryCountRef.current += 1;
                const delayMs = isRoutineRefresh
                  ? 120
                  : Math.min(4500, autoRetryCountRef.current * 900);
                if (!isRoutineRefresh) {
                  showTempHint('流连接刷新中，自动续播...');
                }
                retryTimerRef.current = window.setTimeout(() => {
                  retryTimerRef.current = null;
                  silentReconnectRef.current = true;
                  setDirectPlayError(null);
                  setDirectReloadTick((n) => n + 1);
                }, delayMs);
              }}
              onPlaying={() => {
                setIsLoading(false);
                isMediaActivelyPlayingRef.current = true;
                if (directHeartbeatWatchdogRef.current !== null) {
                  window.clearTimeout(directHeartbeatWatchdogRef.current);
                }
                directHeartbeatWatchdogRef.current = window.setTimeout(() => {
                  directHeartbeatWatchdogRef.current = null;
                  isMediaActivelyPlayingRef.current = false;
                  syncWatchTrackerRef.current();
                }, 4000);
                syncWatchTrackerRef.current();
                const now = Date.now();
                if (playingSinceRef.current === null) {
                  playingSinceRef.current = now;
                } else if (now - playingSinceRef.current >= 12000) {
                  // Only reset retry & failure counters after >= 12s of genuinely continuous playback!
                  // Never reset on the very first frame, otherwise a flaky line that plays 2s and drops will loop forever.
                  autoRetryCountRef.current = 0;
                  recentFailTimestampsRef.current = [];
                  const currentActiveLine =
                    streamOptions.lines.find((l) => l.active)?.id || directLineId || null;
                  if (currentActiveLine) {
                    stableLineIdRef.current = currentActiveLine;
                  }
                  triedLinesRef.current = new Set();
                }
              }}
              onStats={handleDirectStats}
              onError={(reason) => {
                if (directHeartbeatWatchdogRef.current !== null) {
                  window.clearTimeout(directHeartbeatWatchdogRef.current);
                  directHeartbeatWatchdogRef.current = null;
                }
                isMediaActivelyPlayingRef.current = false;
                syncWatchTrackerRef.current();
                playingSinceRef.current = null;
                const now = Date.now();
                recentFailTimestampsRef.current = [
                  ...recentFailTimestampsRef.current.filter((ts) => now - ts < 45000),
                  now,
                ];
                if (
                  (autoRetryCountRef.current >= 1 || recentFailTimestampsRef.current.length >= 2) &&
                  trySwitchFallbackLine('当前线路拉流异常')
                ) {
                  autoRetryCountRef.current = 0;
                  setDirectPlayError(null);
                  return;
                }
                if (autoRetryCountRef.current < 3) {
                  autoRetryCountRef.current += 1;
                  const delayMs = autoRetryCountRef.current * 1000;
                  showTempHint('线路波动，自动重连中...');
                  if (retryTimerRef.current !== null) {
                    window.clearTimeout(retryTimerRef.current);
                  }
                  retryTimerRef.current = window.setTimeout(() => {
                    retryTimerRef.current = null;
                    silentReconnectRef.current = true;
                    setDirectReloadTick((n) => n + 1);
                  }, delayMs);
                  return;
                }
                setDirectPlayError(reason);
                setIsLoading(false);
              }}
            />
          ) : (
            !isLoading &&
            !isCastSuspended && (
              <div className="direct-status-wrap">
                <div className="direct-status-card">
                  <div className="pane-empty-title">
                    {directStream?.status === 'offline'
                      ? `${directStream.anchorName ? `${directStream.anchorName} · ` : ''}暂未开播`
                      : '直连拉流暂未成功'}
                  </div>
                  <div className="pane-empty-sub">
                    {directPlayError || directStream?.error || '未能解析到实时流地址'}
                  </div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                    <button className="primary-btn" onClick={handleReload}>
                      <RefreshCw size={12} />
                      <span>重试直连</span>
                    </button>
                    <button
                      className="icon-btn"
                      onClick={() => onToggleMode(pane.slotIndex, 'full')}
                    >
                      <Globe size={12} />
                      <span>切网页模式</span>
                    </button>
                  </div>
                </div>
              </div>
            )
          )}
          {isCastSuspended && (
            <div className="cast-suspend-overlay">
              <div className="cast-suspend-card">
                <div className="cast-suspend-icon" aria-hidden="true">
                  <Tv size={22} />
                </div>
                <div className="cast-suspend-title">
                  正在 {castDeviceLabel || '电视大屏'} 纯净播放
                </div>
                {castMetricsText && (
                  <div className="cast-suspend-metrics">{castMetricsText}</div>
                )}
                <div className="cast-suspend-desc">
                  已确认电视首帧出画，电脑本机已自动省流挂起（大屏弹幕同屏与观看时长持续运行中；电视断开后自动恢复）
                </div>
                <div className="cast-suspend-actions">
                  <button
                    type="button"
                    className="primary-btn"
                    onClick={onResumeLocalFromCast}
                  >
                    <MonitorPlay size={12} />
                    <span>恢复本机同看</span>
                  </button>
                  {isMiniTarget && onExitMiniMode && (
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={onExitMiniMode}
                    >
                      <PictureInPicture2 size={12} />
                      <span>返回主窗口</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={onOpenCastModal}
                  >
                    <Tv size={12} />
                    <span>投屏管理</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={onStopAllCasting}
                  >
                    <PowerOff size={12} />
                    <span>停止投屏</span>
                  </button>
                </div>
              </div>
            </div>
          )}
          {isLoading && !isCastSuspended && !(playbackDelaySeconds > 0 && directStream?.ok && !directPlayError) && (
            <div className="pane-loading-overlay">
              <div
                className="stream-loader-card"
                style={
                  {
                    '--loader-accent': platformMeta?.color || '#007aff',
                  } as React.CSSProperties
                }
              >
                <div className="stream-loader-orb" aria-hidden="true">
                  <span className="stream-loader-ripple r1" />
                  <span className="stream-loader-ripple r2" />
                  <span className="stream-loader-ring" />
                  <span className="stream-loader-core">
                    <Zap size={16} strokeWidth={2.3} />
                  </span>
                </div>
                <div className="stream-loader-body">
                  <div className="stream-loader-title">
                    <span>{platformMeta ? `${platformMeta.shortName} · ` : ''}极速直连拉流中</span>
                    <span className="stream-loader-bars" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                      <i />
                    </span>
                  </div>
                  <div className="stream-loader-track" aria-hidden="true">
                    <span className="stream-loader-beam" />
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : isWebPane && pane.url ? (
        <div className="web-pane-stage">
          {mountReady && (
            <webview
              key={`web-${pane.uid}-${webUaMode}`}
              ref={(node) => {
                webviewRef.current = node as WebviewElement | null;
              }}
              className="pane-webview is-free-web"
              src={resolvedWebSrc}
              partition="persist:livehub"
              useragent={webUaMode === 'mobile' ? WEB_MOBILE_UA : WEB_DESKTOP_UA}
              {...WEBVIEW_ALLOW_POPUPS}
            />
          )}
          {(isLoading || !mountReady) && (
            <div className="web-loading-bar" aria-hidden="true">
              <span className="web-loading-bar-beam" />
            </div>
          )}
          {webLoadError && !isLoading && (
            <div className="pane-loading-overlay">
              <div className="direct-status-card">
                <div className="pane-empty-title">网页暂时无法打开</div>
                <div className="pane-empty-sub">
                  {webLoadError.desc} ({webLoadError.code})
                </div>
                <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                  <button
                    className="primary-btn"
                    onClick={() => {
                      setWebLoadError(null);
                      handleReload();
                    }}
                  >
                    <RefreshCw size={12} />
                    <span>重新加载</span>
                  </button>
                  <button className="icon-btn" onClick={handleOpenWebExternal}>
                    <ExternalLink size={12} />
                    <span>浏览器打开</span>
                  </button>
                </div>
              </div>
            </div>
          )}
          {stageDockSwitchOverlay}
        </div>
      ) : pane.url && webviewPreloadPath ? (
        isCastSuspended ? (
          <div className="direct-stage">
            <div className="cast-suspend-overlay">
              <div className="cast-suspend-card">
                <div className="cast-suspend-icon" aria-hidden="true">
                  <Tv size={22} />
                </div>
                <div className="cast-suspend-title">
                  正在 {castDeviceLabel || '电视大屏'} 纯净播放
                </div>
                {castMetricsText && (
                  <div className="cast-suspend-metrics">{castMetricsText}</div>
                )}
                <div className="cast-suspend-desc">
                  已确认电视首帧出画，电脑本机已自动省流挂起（大屏弹幕同屏与观看时长持续运行中）
                </div>
                <div className="cast-suspend-actions">
                  <button
                    type="button"
                    className="primary-btn"
                    onClick={onResumeLocalFromCast}
                  >
                    <MonitorPlay size={12} />
                    <span>恢复本机同看</span>
                  </button>
                  {isMiniTarget && onExitMiniMode && (
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={onExitMiniMode}
                    >
                      <PictureInPicture2 size={12} />
                      <span>返回主窗口</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={onOpenCastModal}
                  >
                    <Tv size={12} />
                    <span>投屏管理</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={onStopAllCasting}
                  >
                    <PowerOff size={12} />
                    <span>停止投屏</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <>
            {mountReady && (
              <webview
                key={pane.uid}
                ref={(node) => {
                  webviewRef.current = node as WebviewElement | null;
                }}
                className="pane-webview"
                src={pane.url}
                partition="persist:livehub"
                preload={webviewPreloadPath}
                {...WEBVIEW_ALLOW_POPUPS}
              />
            )}
            {(isLoading || !mountReady) && (
              <div className="pane-loading-overlay">
                <div className="pane-loading-pill">
                  <span className="pane-spinner" />
                  <span>正在加载 {platformMeta?.shortName || ''} 直播间...</span>
                </div>
              </div>
            )}
          </>
        )
      ) : (
        <div className="pane-empty">
          <div className="pane-empty-card">
            <div className="pane-empty-icon" aria-hidden="true">
              <MonitorPlay size={22} strokeWidth={1.8} />
            </div>
            <div className="pane-empty-title">画面 {pane.slotIndex + 1}</div>
            <div className="pane-empty-sub">
              点击或拖拽左侧主播到这里，也可以直接粘贴直播间链接或任意网址
            </div>
            <form className="pane-quick-form" onSubmit={(e) => void handleQuickSubmit(e)}>
              <input
                className="text-input"
                value={quickInput}
                onChange={(e) => {
                  setQuickInput(e.target.value);
                  setQuickPendingRoomId(null);
                  setQuickError(null);
                }}
                placeholder="粘贴直播间链接 / 任意网址 (douyin.com, bilibili.com)"
              />
              <button type="submit" className="primary-btn" disabled={quickResolving}>
                {quickResolving ? '解析中' : '打开'}
              </button>
            </form>
            {quickPendingRoomId && (
              <div className="platform-picker">
                {PLATFORM_LIST.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="platform-chip"
                    style={{ color: p.color, background: p.bgTint }}
                    onClick={() => handleQuickPickPlatform(p.id)}
                  >
                    {p.shortName}
                  </button>
                ))}
              </div>
            )}
            {quickError && <div className="form-hint">{quickError}</div>}
            {channelOptions.length > 0 && (
              <div className="pane-quick-chips">
                {channelOptions.slice(0, 6).map((ch) => {
                  const meta = getChannelPlatformMeta(ch.platform);
                  return (
                    <button
                      key={ch.id}
                      className="quick-channel-chip"
                      onClick={() => onSelectChannelId(pane.slotIndex, ch.id)}
                    >
                      <span style={{ color: meta.color }}>{meta.shortName}</span>
                      <span>{ch.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
            <div className="pane-empty-web-row">
              <span className="pane-empty-web-label">边看边刷</span>
              {QUICK_WEB_PRESETS.map((site) => (
                <button
                  key={site.url}
                  type="button"
                  className="quick-channel-chip quick-web-chip"
                  onClick={() =>
                    onLoadUrlInPane(pane.slotIndex, site.url, site.name, null, 'web')
                  }
                  title={`在此窗格打开 ${site.name}（复用已登录 Cookie）`}
                >
                  <Globe size={11} style={{ color: '#6366f1' }} />
                  <span>{site.name}</span>
                </button>
              ))}
              <button
                type="button"
                className="quick-channel-chip"
                onClick={() =>
                  onLoadUrlInPane(
                    pane.slotIndex,
                    PLATFORMS.xiaohongshu.homeUrl,
                    '小红书直播广场',
                    null,
                    'xiaohongshu',
                    'full'
                  )
                }
                title="打开小红书直播广场（登录后可看关注开播列表，进房可一键切纯净直连）"
              >
                <span style={{ color: PLATFORMS.xiaohongshu.color }}>小红书</span>
                <span>直播广场</span>
              </button>
            </div>
          </div>
        </div>
      )}
      {!isWebPane && stageDockSwitchOverlay}
    </div>
  );
});
