import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  session,
  shell,
  Tray,
  webContents,
} from 'electron';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { VersionedStateAuthority } from '../shared/cast-command';
import { ensurePaneUids, mergeLoadedPanes } from '../shared/pane-identity';
import {
  buildCanonicalUrl,
  buildWebRoomId,
  DEFAULT_BOSS_KEY_SHORTCUT,
  detectPlatformFromUrl,
  formatBossKeyShortcut,
  isAuthenticatedXiaohongshuWebSession,
  isLivePlatform,
  isValidLayoutMode,
  isValidXiaohongshuRoomId,
  parseLiveInput,
  PLATFORMS,
  defaultSidebarShortcut,
  resolveBossKeyShortcut,
  SAMPLE_CHANNELS,
  sanitizeXiaohongshuLiveRoomUrl,
  suggestWebSiteName,
} from '../shared/platforms';
import { clampStageDockCount, clampStageRowRatio, resolveStageMainSlotIndex } from '../shared/stage-layout';
import { NORMAL_WINDOW_MIN_HEIGHT, NORMAL_WINDOW_MIN_WIDTH, createInitialMiniWindowState } from '../shared/mini-window';
import type {
  ActiveWatchPanePayload,
  AppSettings,
  AuthStatusMap,
  CastConfigPatch,
  ChannelLibraryOperation,
  ChannelPlatform,
  DirectStreamRequest,
  LiveStatusCheckItem,
  MiniWindowBounds,
  MiniWindowState,
  PaneSlot,
  PendingRecording,
  PlayerLiveStatusReport,
  PersistedState,
  PlatformId,
  ResolvedLiveInput,
  StartRecordingInput,
  UpdateDownloadOptions,
  WatchStatsSaveOptions,
  WatchStatsStore,
  WindowBounds,
} from '../shared/types';
import { WatchStatsTracker } from '../shared/watch-stats-tracker';
import { finishStateSaveForQuit, StatePersistence } from './state-persistence';
import { MiniWindowController } from './mini-window-controller';
import { projectPadAuthSummary } from './pad-projection';
import { CastServer } from './cast-server';
import { LIVEHUB_PARTITION as LIVEHUB_PARTITION_SHARED } from './constants';
import {
  awaitPaneRecording,
  forgetPaneRecording,
  getPaneRecordingInfo,
  getRecordDir,
  getCacheUsage,
  getRecordDirUsage,
  recoverPendingRecordings,
  setRecordDir,
  startPaneRecording,
  stopAllRecordings,
  stopPaneRecording,
} from './recorder-manager';
import { applyAuthoritativeLibraryOperation } from './library-operation';
import { createDouyuFollowService, type DouyuFollowHttpRequest } from './douyu-follow';
import { LiveStatusCoordinator } from './live-status-coordinator';
import { normalizeLiveTarget, projectRestrictedLiveInputFailure, requestRestrictedHttp, validateRestrictedLiveUrl, type RestrictedFetcher, type RestrictedHttpOptions } from './restricted-http';
import { WatchStatsDiskPersistence } from './watch-stats-persistence';
import {
  checkLiveStatuses,
  cleanupStreamExtractor,
  enrichXiaohongshuRoomMeta,
  resolveDirectStream,
  resolveDouyuRealRid,
  type StreamTransportOptions,
} from './stream-extractor';
import { DanmakuManager } from './danmaku-manager';
import {
  clearDiagnostics,
  getDiagnostics,
  recordDiagnostic,
  subscribeDiagnostics,
} from './diagnostics';
import {
  getNativeCore,
  getRustCoreStatus,
  runHybridDanmakuBenchmark,
} from './native-core';
import {
  cancelActiveUpdateDownload,
  checkForAppUpdates,
  downloadUpdateAsset,
  installDownloadedUpdate,
  openSafeExternalUrl,
  RELEASES_PAGE_URL,
} from './updater';

// Enable hardware video decode + Windows HEVC (MediaFoundation) + GPU rasterization + auto-play
app.commandLine.appendSwitch(
  'enable-features',
  'PlatformHEVCDecoderSupport,PlatformHEVCEncoderSupport'
);
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-accelerated-video-decode');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Prevent Chromium from auto-pausing or throttling live video when occluded or in background
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

// Single source of truth lives in ./constants so the recorder can import it too.
const LIVEHUB_PARTITION = LIVEHUB_PARTITION_SHARED;

/** Recording directory from persisted settings; refreshed when settings load. */
let cachedRecordDir: string | undefined;

/** Recordings recovered at startup, surfaced to the renderer once. */
let pendingRecordingRecovery: PendingRecording[] = [];

/** Currently registered sidebar-toggle accelerator ('' when disabled). */
let currentSidebarShortcut = '';
const isMac = process.platform === 'darwin';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Edg/136.0.0.0';

let mainWindow: BrowserWindow | null = null;
let mainFrameNavGeneration = 0;
let mainFrameSendValidity = new AbortController();
let playerWindowFullscreen: 'active' | 'leaving' | 'reentering' | null = null;
let tray: Tray | null = null;
let isBossHidden = false;
let isQuitting = false;
let currentBossShortcut = DEFAULT_BOSS_KEY_SHORTCUT;
let latestWindowBounds: WindowBounds | undefined;
let latestMiniWindowBounds: MiniWindowBounds | undefined;
let currentWindowDarkTheme = false;
let miniWindowController: MiniWindowController | null = null;
let lastSavedState: PersistedState | null = null;
let stateAuthority: VersionedStateAuthority | null = null;
let pendingStateLoad: Promise<PersistedState | null> | null = null;
const statePersistence = new StatePersistence({
  getFilePath: getStateFilePath,
  getLatestState: () => stateAuthority?.getState() ?? lastSavedState,
  getWindowBounds: () => latestWindowBounds,
  getMiniWindowBounds: () => latestMiniWindowBounds,
  onReadOnlyRecoveryChanged: (readOnly, error) => {
    if (readOnly) {
      recordDiagnostic('warn', 'system', `无法读取状态文件，已保护原文件：${error instanceof Error ? error.message : String(error)}`);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('livehub:state-read-only-recovery', readOnly);
    }
  },
  onStatusChanged: (failed, error) => {
    if (failed) {
      recordDiagnostic('error', 'system', `状态保存失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('livehub:state-persistence-status', failed);
    }
  },
});
let beforeCloseAckResolver: (() => void) | null = null;
const watchStatsPersistence = new WatchStatsDiskPersistence({
  getFilePath: () => getWatchStatsFilePath(),
  onDiagnostic: (level, message) => recordDiagnostic(level, 'system', message),
});
const mainWatchStatsTracker = new WatchStatsTracker({
  loadStats: () => watchStatsPersistence.load(),
  saveStats: (store, opts) => watchStatsPersistence.save(store, opts),
  isDocumentHiddenFn: () => false,
});
let castServer: CastServer | null = null;
const liveStatuses = new LiveStatusCoordinator(
  (items) => checkLiveStatuses(items, { transportPolicy: 'restricted' }),
  (packet) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('livehub:live-statuses-sync', packet);
    }
    castServer?.notifyLiveStatusesUpdated(packet.statuses, packet.statusSeq);
  }
);
let boundsSaveTimer: NodeJS.Timeout | null = null;
const loginWindows = new Map<PlatformId, BrowserWindow>();
const extraWindows = new Set<BrowserWindow>();
const freeWebContentsIds = new Set<number>();
const mobileWebContentsIds = new Set<number>();
let authSyncTimer: NodeJS.Timeout | null = null;
let lastEmittedAuthJson = '';
const danmakuAuthRevisions = { douyu: 0, bilibili: 0 };
const DANMAKU_AUTH_COOKIE_NAMES = {
  douyu: new Set(['acf_auth', 'dy_auth']),
  bilibili: new Set(['SESSDATA', 'bili_jct']),
};
const danmakuManager = new DanmakuManager(
  (batch) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('livehub:danmaku-batch', batch);
    }
  },
  {
    emitSuperChat: (ev) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('livehub:superchat-event', ev);
      }
    },
    emitStatus: (ev) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('livehub:danmaku-status', ev);
      }
    },
    getSession: () => session.fromPartition(LIVEHUB_PARTITION),
  }
);

subscribeDiagnostics((entry) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('livehub:diagnostic-log', entry);
  }
});

function invalidateMainFrameSends(): void {
  mainFrameNavGeneration++;
  mainFrameSendValidity.abort();
  mainFrameSendValidity = new AbortController();
}

function emitWatchStatsSnapshotToRenderer(force = false): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const windowHidden = !mainWindow.isVisible() || mainWindow.isMinimized();
  if (!force && (isBossHidden || windowHidden)) return;
  try {
    mainWindow.webContents.send(
      'livehub:watch-stats-updated',
      mainWatchStatsTracker.getSyncSnapshot()
    );
  } catch {
    // Ignore if webContents is not ready
  }
}

mainWatchStatsTracker.subscribeRealtime(() => {
  emitWatchStatsSnapshotToRenderer(false);
});

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.exit(0);
}

app.on('second-instance', showMainWindow);

function getStateFilePath(): string {
  return path.join(app.getPath('userData'), 'livehub-state.json');
}

function getWatchStatsFilePath(): string {
  return path.join(app.getPath('userData'), 'livehub-watch-stats.json');
}

function createDefaultPanes(): PaneSlot[] {
  return ensurePaneUids(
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
  );
}

function createDefaultSettings(): AppSettings {
  return {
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
    theme: 'light',
    customGroups: [],
    hiddenDefaultGroups: [],
    splitRatios: { col: 50, row: 50 },
    bossKeyShortcut: DEFAULT_BOSS_KEY_SHORTCUT,
    panes: createDefaultPanes(),
  };
}

function createDefaultState(): PersistedState {
  return {
    channels: SAMPLE_CHANNELS,
    settings: createDefaultSettings(),
  };
}

function loadPersistedState(): Promise<PersistedState | null> {
  if (stateAuthority) return Promise.resolve(stateAuthority.getState());
  if (isQuitting) return Promise.resolve(null);
  pendingStateLoad ??= readPersistedState().finally(() => { pendingStateLoad = null; });
  return pendingStateLoad;
}

async function readPersistedState(): Promise<PersistedState | null> {
  const recovering = statePersistence.isReadOnlyRecovery;
  const authority = await statePersistence.readInitialState((raw) => {
    const parsed = JSON.parse(raw) as Partial<PersistedState> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        (parsed.channels !== undefined && !Array.isArray(parsed.channels)) ||
        (parsed.settings !== undefined && (!parsed.settings || typeof parsed.settings !== 'object' || Array.isArray(parsed.settings))) ||
        (parsed.channels === undefined && parsed.settings === undefined)) {
      throw new Error('状态文件格式无效');
    }
    const defaults = createDefaultSettings();
    const layout = isValidLayoutMode(parsed.settings?.layout) ? parsed.settings.layout : defaults.layout;
    const stageDockCount = layout === 'stage' || parsed.settings?.stageDockCount !== undefined
      ? clampStageDockCount(parsed.settings?.stageDockCount)
      : undefined;
    const stageMainSlotIndex = layout === 'stage' || parsed.settings?.stageMainSlotIndex !== undefined
      ? resolveStageMainSlotIndex({ layout: 'stage', stageDockCount, stageMainSlotIndex: parsed.settings?.stageMainSlotIndex })
      : undefined;
    const panes = Array.isArray(parsed.settings?.panes) && parsed.settings.panes.length === 4
      ? mergeLoadedPanes(parsed.settings.panes, defaults.panes)
      : defaults.panes;
    const loaded: PersistedState = {
      revision: parsed.revision,
      libraryRevision: parsed.libraryRevision,
      channels: Array.isArray(parsed.channels) ? parsed.channels : SAMPLE_CHANNELS,
      settings: {
        ...defaults,
        ...parsed.settings,
        layout,
        stageDockCount,
        stageMainSlotIndex,
        ...(layout === 'stage' ? {
          splitRatios: {
            col: parsed.settings?.splitRatios?.col ?? 50,
            row: clampStageRowRatio(parsed.settings?.splitRatios?.row),
          },
        } : {}),
        bossKeyShortcut: resolveBossKeyShortcut(parsed.settings?.bossKeyShortcut),
        panes,
      },
    };
    return new VersionedStateAuthority(loaded);
  }, () => new VersionedStateAuthority(createDefaultState()));
  if (!authority || isQuitting) return null;

  const loaded = authority.getState();
  stateAuthority = authority;
  lastSavedState = loaded;
  latestWindowBounds = loaded.settings.windowBounds;
  latestMiniWindowBounds = loaded.settings.miniWindowBounds;
  liveStatuses.setChannels(loaded.channels, false);
  if (recovering) {
    castServer?.notifyLibrarySynced(authority.getLibrarySnapshot());
    const settings = loaded.settings;
    registerBossShortcut(resolveBossKeyShortcut(settings.bossKeyShortcut));
    await castServer?.updateConfig({
      bindAddress: settings.castBindAddress,
      port: settings.castPort,
      targetSlotIndex: settings.castTargetSlotIndex,
      localSuspendOnPlaying: settings.castLocalSuspend,
      tvDanmakuScale: settings.castDanmakuScale,
    });
  }
  return loaded;
}

function writeAuthoritativeStateToDisk(authoritative: PersistedState, notify = true): Promise<boolean> {
  if (statePersistence.isReadOnlyRecovery) return Promise.resolve(false);
  lastSavedState = authoritative;
  if (notify) castServer?.notifyDesktopStateChanged(authoritative);

  return statePersistence.saveLatest();
}

function acceptDesktopSnapshot(incoming: PersistedState) {
  return statePersistence.isReadOnlyRecovery ? undefined : stateAuthority?.acceptDesktopSnapshot(incoming);
}

async function savePersistedStateFromDesktop(incoming: PersistedState): Promise<number | void> {
  const accepted = acceptDesktopSnapshot(incoming);
  if (!accepted) return;
  const { state, revision } = accepted;
  await writeAuthoritativeStateToDisk(state);
  return revision;
}

function cookieDomainMatches(cookieDomain: string | undefined, domainKeyword: string): boolean {
  const clean = (cookieDomain || '').toLowerCase().replace(/^\./, '');
  return clean === domainKeyword || clean.endsWith(`.${domainKeyword}`);
}

const douyuFollowService = createDouyuFollowService({
  getCookieHeader: async () => {
    const cookies = await session
      .fromPartition(LIVEHUB_PARTITION)
      .cookies.get({ url: 'https://www.douyu.com' });
    if (!cookies.some((c) => (c.name === 'acf_auth' || c.name === 'dy_auth') && Boolean(c.value))) {
      return null;
    }
    return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  },
  fetchHttp: async (req: DouyuFollowHttpRequest) => {
    const { response } = await requestRestrictedHttp(
      req.url,
      { method: req.method, headers: req.headers, body: req.body },
      { timeoutMs: 8000 }
    );
    return { status: response.status, body: await response.text() };
  },
  now: () => Date.now(),
});

async function computeAuthStatus(): Promise<AuthStatusMap> {
  const liveSession = session.fromPartition(LIVEHUB_PARTITION);
  const danmakuRevisions = { ...danmakuAuthRevisions };
  const [cookies, douyuSendCookies] = await Promise.all([
    liveSession.cookies.get({}),
    liveSession.cookies.get({ url: 'https://www.douyu.com' }),
  ]);

  const findCookie = (domainKeyword: string, names: string[]) =>
    cookies.find(
      (c) =>
        cookieDomainMatches(c.domain, domainKeyword) &&
        names.includes(c.name) &&
        Boolean(c.value)
    );

  const huyaCookie = findCookie('huya.com', ['yyuid', 'udb_uid', 'username']);
  const huyaName = findCookie('huya.com', ['username'])?.value;
  const douyuCookie = findCookie('douyu.com', ['acf_auth', 'dy_auth', 'acf_uid', 'acf_username']);
  const douyuAuthCookie = findCookie('douyu.com', ['acf_auth', 'dy_auth']);
  const douyuUid = findCookie('douyu.com', ['acf_uid'])?.value;
  const douyuName = findCookie('douyu.com', ['acf_username', 'acf_uid'])?.value;
  const biliCookie = findCookie('bilibili.com', ['SESSDATA']);
  const biliCsrf = findCookie('bilibili.com', ['bili_jct']);
  const biliUid = findCookie('bilibili.com', ['DedeUserID'])?.value;
  danmakuManager.setLocalAuthorUid('douyu', douyuAuthCookie ? douyuUid : undefined);
  danmakuManager.setLocalAuthorUid('bilibili', biliCookie ? biliUid : undefined);
  const douyinCookie = findCookie('douyin.com', [
    'sessionid',
    'sessionid_ss',
    'sid_tt',
    'uid_tt',
  ]);
  const douyinUid = findCookie('douyin.com', ['uid_tt'])?.value;
  const xhsCookie = cookies.find(
    (c) =>
      cookieDomainMatches(c.domain, 'xiaohongshu.com') &&
      c.name === 'web_session' &&
      isAuthenticatedXiaohongshuWebSession(c.value)
  );

  const decodeSafe = (val?: string) => {
    if (!val) return undefined;
    try {
      return decodeURIComponent(val);
    } catch {
      return val;
    }
  };

  return {
    huya: {
      loggedIn: Boolean(huyaCookie),
      accountHint: huyaCookie ? decodeSafe(huyaName) || `UID ${huyaCookie.value}` : undefined,
    },
    douyu: {
      loggedIn: Boolean(douyuCookie),
      accountHint: douyuCookie ? decodeSafe(douyuName) || '已验证' : undefined,
      danmakuAuth: {
        ready: douyuSendCookies.some(({ name, value }) => DANMAKU_AUTH_COOKIE_NAMES.douyu.has(name) && Boolean(value)),
        revision: danmakuRevisions.douyu,
      },
    },
    bilibili: {
      loggedIn: Boolean(biliCookie),
      accountHint: biliCookie ? (biliUid ? `UID ${biliUid}` : '已验证') : undefined,
      danmakuAuth: {
        ready: Boolean(biliCookie && biliCsrf),
        revision: danmakuRevisions.bilibili,
      },
    },
    douyin: {
      loggedIn: Boolean(douyinCookie),
      accountHint: douyinCookie ? (douyinUid ? '账号已登录' : '已验证') : undefined,
    },
    xiaohongshu: {
      loggedIn: Boolean(xhsCookie),
      accountHint: xhsCookie ? '账号已登录' : undefined,
    },
  };
}

function notifyAuthStatusChanged(changedPlatform?: PlatformId): void {
  if (authSyncTimer) clearTimeout(authSyncTimer);
  authSyncTimer = setTimeout(() => {
    void computeAuthStatus().then((status) => {
      const serialized = JSON.stringify(status);
      if (serialized === lastEmittedAuthJson) return;
      lastEmittedAuthJson = serialized;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('livehub:auth-changed', {
          status,
          changedPlatform,
        });
      }
      if (changedPlatform) {
        const popup = loginWindows.get(changedPlatform);
        if (popup && !popup.isDestroyed() && status[changedPlatform].loggedIn) {
          popup.setTitle(`${PLATFORMS[changedPlatform].name} — 登录成功！可关闭窗口（已解锁高画质 Cookie）`);
        }
      }
    });
  }, 400);
}

// Ad-source & P2P upload domains/paths (based on douyu-p2p-block, Huya-Ad-Skipper, better-douyin & live telemetry traces)
// Passing explicit URL patterns lets Chromium filter in C++ inside the Network Service without waking main-process JS
// on every normal video chunk / image / API request (critical for Douyin / Bilibili smooth playback).
const AD_AND_BLOAT_FILTER_URLS = [
  '*://*.va.huya.com/*',
  '*://*.p2p.huya.com/*',
  '*://statwup.huya.com/*',
  '*://ylog.huya.com/*',
  '*://stat.huya.com/*',
  '*://ad.huya.com/*',
  '*://*.ourdvsss.com/live*',
  '*://api.galaxyclouds.cn/p2p*',
  '*://*.congyicn.com/*',
  '*://proxy-tel-s.alicdn.com/f/pcdn*',
  '*://sdkapi.douyucdn.cn/p2p*',
  '*://dot.douyu.com/*',
  '*://rtb.douyu.com/*',
  '*://wan.douyu.com/*',
  '*://cm.bilibili.com/*',
  '*://data.bilibili.com/*',
  '*://*.hdslb.com/*bili-collect*',
  '*://*.bilibili.com/*bili-collect*',
  '*://*.bilibili.com/*reporter-pb/*',
  '*://ad.toutiao.com/*',
  '*://analytics.oceanengine.com/*',
  '*://mon.snssdk.com/*',
  '*://mon.zijieapi.com/*',
  '*://is.snssdk.com/ad*',
  '*://*.snssdk.com/*pangolin-sdk*',
  '*://*.doubleclick.net/*',
  '*://*.googlesyndication.com/*',
  '*://*.googleadservices.com/*',
  '*://*.google-analytics.com/*',
  '*://*.googletagmanager.com/*',
  '*://hm.baidu.com/*',
  '*://*.cnzz.com/*',
  '*://pos.baidu.com/*',
  '*://cpro.baidu.com/*',
  '*://*.tanx.com/*',
  '*://*/*.svga',
  '*://*/*.svga?*',
  '*://*.huya.com/*sidebarNavGroup/*',
  '*://*.msstatic.com/*sidebarNavGroup/*',
  '*://*.huya.com/*anchorpost/*',
  '*://*.msstatic.com/*anchorpost/*',
  '*://*.hdslb.com/*bfs/activity-plat/*',
  '*://activity.hdslb.com/blackboard/*',
];

const HARD_AD_AND_P2P_RE =
  /(\.va\.huya\.com|\.p2p\.huya\.com|statwup\.huya\.com|ylog\.huya\.com|stat\.huya\.com|ad\.huya\.com|ourdvsss\.com\/live\?msg=getpeer|api\.galaxyclouds\.cn\/p2p|congyicn\.com\/(?:FlashP2PMonitorNew|dist\/yhp2p)|proxy-tel-s\.alicdn\.com\/f\/pcdn|sdkapi\.douyucdn\.cn\/p2p|dot\.douyu\.com|rtb\.douyu\.com|wan\.douyu\.com|cm\.bilibili\.com|data\.bilibili\.com|bili-collect\.js|reporter-pb\/|ad\.toutiao\.com|analytics\.oceanengine\.com|mon\.snssdk\.com|mon\.zijieapi\.com|is\.snssdk\.com\/ad|pangolin-sdk|doubleclick\.net|googlesyndication\.com|googleadservices\.com|google-analytics\.com|googletagmanager\.com|hm\.baidu\.com|cnzz\.com|pos\.baidu\.com|cpro\.baidu\.com|tanx\.com)/i;

const BLOAT_BLOCK_RE =
  /(\.svga(\?|$)|sidebarNavGroup\/|anchorpost\/|bfs\/activity-plat\/|activity\.hdslb\.com\/blackboard\/)/i;

const AUTH_COOKIE_NAMES_BY_PLATFORM: Record<PlatformId, Set<string>> = {
  huya: new Set(['yyuid', 'udb_uid', 'username']),
  douyu: new Set(['acf_auth', 'dy_auth', 'acf_uid', 'acf_username']),
  bilibili: new Set(['SESSDATA', 'DedeUserID', 'bili_jct']),
  douyin: new Set(['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt']),
  xiaohongshu: new Set(['web_session']),
};

let mobileHeaderHookWide = false;

function refreshLiveSessionHeaderHooks(force = false): void {
  const needWide = mobileWebContentsIds.size > 0;
  if (!force && needWide === mobileHeaderHookWide) return;
  mobileHeaderHookWide = needWide;

  const liveSession = session.fromPartition(LIVEHUB_PARTITION);
  const urls = needWide
    ? ['http://*/*', 'https://*/*']
    : [
        'https://api.live.bilibili.com/*',
        'https://api.bilibili.com/*',
        'https://www.douyu.com/*',
      ];

  liveSession.webRequest.onBeforeSendHeaders({ urls }, (details, callback) => {
    const isMobileWeb =
      needWide &&
      typeof details.webContentsId === 'number' &&
      mobileWebContentsIds.has(details.webContentsId);
    const needsBiliOrDouyuHeaders =
      details.url.startsWith('https://api.live.bilibili.com/') ||
      details.url.startsWith('https://api.bilibili.com/') ||
      details.url.startsWith('https://www.douyu.com/');

    if (!isMobileWeb && !needsBiliOrDouyuHeaders) {
      callback({});
      return;
    }

    const headers = { ...details.requestHeaders };

    if (isMobileWeb) {
      for (const key of Object.keys(headers)) {
        const lower = key.toLowerCase();
        if (
          lower === 'sec-ch-ua' ||
          lower === 'sec-ch-ua-full-version-list' ||
          lower === 'sec-ch-ua-platform-version'
        ) {
          delete headers[key];
        }
      }
      headers['Sec-CH-UA-Mobile'] = '?1';
      headers['Sec-CH-UA-Platform'] = '"iOS"';
    }

    if (needsBiliOrDouyuHeaders) {
      const hasRef = Object.keys(headers).some((k) => k.toLowerCase() === 'referer');
      const hasOrigin = Object.keys(headers).some((k) => k.toLowerCase() === 'origin');
      if (details.url.includes('douyu.com')) {
        if (!hasRef) headers['Referer'] = 'https://www.douyu.com/';
        if (!hasOrigin) headers['Origin'] = 'https://www.douyu.com';
      } else {
        if (!hasRef) headers['Referer'] = 'https://live.bilibili.com/';
        if (!hasOrigin) headers['Origin'] = 'https://live.bilibili.com';
      }
    }

    callback({ requestHeaders: headers });
  });
}

function setMobileWebContentsFlag(webContentsId: number, isMobile: boolean): void {
  const changed = isMobile
    ? !mobileWebContentsIds.has(webContentsId)
    : mobileWebContentsIds.has(webContentsId);
  if (!changed) return;
  if (isMobile) {
    mobileWebContentsIds.add(webContentsId);
  } else {
    mobileWebContentsIds.delete(webContentsId);
  }
  refreshLiveSessionHeaderHooks(false);
}

function isAllowedSessionPermission(permission: string): boolean {
  // 'media'（摄像头 / 麦克风 / 扬声器）刻意不放行：应用不做音视频采集，纯播放也不需要该权限。
  // 任何页面（含广告 iframe、自由网页分屏）都不应静默拿到它。
  return (
    permission === 'fullscreen' ||
    permission === 'mediaKeySystem' ||
    permission === 'pointerLock' ||
    permission === 'clipboard-sanitized-write'
  );
}

function configureLiveSession(): void {
  const liveSession = session.fromPartition(LIVEHUB_PARTITION);
  liveSession.setUserAgent(DEFAULT_UA);

  // Intercept only ad sources, P2P upload nodes, telemetry beacons, and heavy promo bloat
  liveSession.webRequest.onBeforeRequest({ urls: AD_AND_BLOAT_FILTER_URLS }, (details, callback) => {
    if (details.resourceType !== 'mainFrame' && HARD_AD_AND_P2P_RE.test(details.url)) {
      callback({ cancel: true });
      return;
    }
    if (
      details.resourceType !== 'mainFrame' &&
      details.resourceType !== 'subFrame' &&
      details.resourceType !== 'stylesheet' &&
      details.resourceType !== 'media' &&
      details.resourceType !== 'webSocket' &&
      BLOAT_BLOCK_RE.test(details.url)
    ) {
      callback({ cancel: true });
      return;
    }
    callback({});
  });

  // Narrow Referer/Origin hook by default; widens automatically only while a mobile-mode webview is open
  refreshLiveSessionHeaderHooks(true);

  // Explicitly approve fullscreen, DRM (mediaKeySystem), pointerLock & copy-link clipboard write inside webviews.
  liveSession.setPermissionCheckHandler((_wc, permission) => isAllowedSessionPermission(permission));
  liveSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(isAllowedSessionPermission(permission));
  });

  liveSession.cookies.on('changed', (_event, cookie, cause, removed) => {
    castServer?.notifyAuthStatusChanged();
    // Ignore transient overwrite removals & non-auth tracking cookie rotations (e.g. Douyin msToken/ttwid)
    if (removed && cause === 'overwrite') return;
    const domain = (cookie.domain || '').toLowerCase();
    let changedPlatform: PlatformId | undefined;
    if (cookieDomainMatches(domain, 'huya.com')) changedPlatform = 'huya';
    else if (cookieDomainMatches(domain, 'douyu.com')) changedPlatform = 'douyu';
    else if (cookieDomainMatches(domain, 'bilibili.com')) changedPlatform = 'bilibili';
    else if (cookieDomainMatches(domain, 'douyin.com')) changedPlatform = 'douyin';
    else if (cookieDomainMatches(domain, 'xiaohongshu.com')) changedPlatform = 'xiaohongshu';
    if (changedPlatform && AUTH_COOKIE_NAMES_BY_PLATFORM[changedPlatform].has(cookie.name)) {
      if (changedPlatform === 'douyu' || changedPlatform === 'bilibili') {
        if (DANMAKU_AUTH_COOKIE_NAMES[changedPlatform].has(cookie.name)) {
          danmakuAuthRevisions[changedPlatform] += 1;
        }
        danmakuManager.setLocalAuthorUid(changedPlatform);
      }
      notifyAuthStatusChanged(changedPlatform);
    }
  });
}

const TRUSTED_THIRD_PARTY_OAUTH_DOMAINS = [
  'open.weixin.qq.com',
  'wx.qq.com',
  'graph.qq.com',
  'ptlogin2.qq.com',
  'ssl.ptlogin2.qq.com',
  'xui.ptlogin2.qq.com',
  'api.weibo.com',
  'passport.weibo.com',
];

const TRUSTED_LIVE_AUTH_PLATFORM_DOMAINS: Array<[string, PlatformId]> = [
  ['huya.com', 'huya'],
  ['yy.com', 'huya'],
  ['douyu.com', 'douyu'],
  ['bilibili.com', 'bilibili'],
  ['douyin.com', 'douyin'],
  ['xiaohongshu.com', 'xiaohongshu'],
];

function isTrustedAuthNavigationUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (TRUSTED_THIRD_PARTY_OAUTH_DOMAINS.some((d) => cookieDomainMatches(host, d))) {
      return true;
    }
    return TRUSTED_LIVE_AUTH_PLATFORM_DOMAINS.some(([d]) => cookieDomainMatches(host, d));
  } catch {
    return false;
  }
}

function classifyTrustedAuthPopupUrl(
  rawUrl: string,
  fallbackPlatform?: PlatformId
): { allowed: boolean; isThirdPartyOAuth: boolean; platform?: PlatformId } {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') {
      return { allowed: false, isThirdPartyOAuth: false };
    }
    const host = parsed.hostname.toLowerCase();
    if (TRUSTED_THIRD_PARTY_OAUTH_DOMAINS.some((d) => cookieDomainMatches(host, d))) {
      return {
        allowed: true,
        isThirdPartyOAuth: true,
        platform: fallbackPlatform,
      };
    }

    const matchedPlatformEntry = TRUSTED_LIVE_AUTH_PLATFORM_DOMAINS.find(([d]) =>
      cookieDomainMatches(host, d)
    );
    if (!matchedPlatformEntry) {
      return { allowed: false, isThirdPartyOAuth: false };
    }

    const isDedicatedAuthSubdomain =
      /^(?:passport|login|account|accounts|sso|udb|i)\./i.test(host);
    const hasAuthPathSegment =
      /(?:^|\/|[._-])(?:passport|login|oauth|authorize|qrcode|qrlogin|sso)(?:\/|$|[._-])/i.test(
        parsed.pathname.toLowerCase()
      );
    if (!isDedicatedAuthSubdomain && !hasAuthPathSegment) {
      return { allowed: false, isThirdPartyOAuth: false };
    }

    return {
      allowed: true,
      isThirdPartyOAuth: false,
      platform: matchedPlatformEntry[1] ?? fallbackPlatform,
    };
  } catch {
    return { allowed: false, isThirdPartyOAuth: false };
  }
}

function openAuthPopupWindow(
  targetUrl: string,
  title?: string,
  platform?: PlatformId,
  allowDuplicatePopup = false
): void {
  if (platform && !allowDuplicatePopup) {
    const existing = loginWindows.get(platform);
    if (existing && !existing.isDestroyed()) {
      existing.show();
      existing.focus();
      return;
    }
  }

  const popup = new BrowserWindow({
    width: 1080,
    height: 760,
    parent: mainWindow ?? undefined,
    title: title || '平台账号登录（Cookie 自动同步至所有画面）',
    backgroundColor: '#111318',
    autoHideMenuBar: true,
    webPreferences: {
      partition: LIVEHUB_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  popup.webContents.setUserAgent(DEFAULT_UA);

  // Restrict child popups & top-level navigations strictly to HTTPS platform auth & trusted OAuth providers
  popup.webContents.on('will-navigate', (navEvent, navigationUrl) => {
    if (!isTrustedAuthNavigationUrl(navigationUrl)) {
      navEvent.preventDefault();
    }
  });

  popup.webContents.setWindowOpenHandler(({ url }) => {
    const authCheck = classifyTrustedAuthPopupUrl(url, platform);
    if (authCheck.allowed) {
      openAuthPopupWindow(
        url,
        authCheck.isThirdPartyOAuth ? '第三方快捷授权登录' : undefined,
        authCheck.platform ?? platform,
        true
      );
    }
    return { action: 'deny' };
  });

  extraWindows.add(popup);
  popup.on('closed', () => {
    extraWindows.delete(popup);
  });

  if (platform) {
    if (!allowDuplicatePopup) {
      loginWindows.set(platform, popup);
    }
    popup.on('closed', () => {
      if (!allowDuplicatePopup && loginWindows.get(platform) === popup) {
        loginWindows.delete(platform);
      }
      if (!isQuitting) {
        notifyAuthStatusChanged(platform);
      }
    });
  }

  void popup.loadURL(targetUrl).catch(() => {});
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function loadBundledAppIcon(targetSize?: number): Electron.NativeImage | null {
  const candidates = [
    path.join(__dirname, '..', '..', 'dist', 'icon.png'),
    path.join(__dirname, '..', '..', 'public', 'icon.png'),
    path.join(__dirname, '..', '..', 'build', 'icon.png'),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const img = nativeImage.createFromPath(candidate);
      if (!img.isEmpty()) {
        return targetSize
          ? img.resize({ width: targetSize, height: targetSize, quality: 'best' })
          : img;
      }
    } catch {
      // Fall through to next candidate
    }
  }
  return null;
}

function createTrayIconImage(targetSize = 32): Electron.NativeImage {
  const bundled = loadBundledAppIcon(targetSize);
  if (bundled) return bundled;

  // Fallback procedural rounded-square blue-purple prism icon with a white play triangle
  const w = 32;
  const h = 32;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    const rowStart = y * (w * 4 + 1);
    raw[rowStart] = 0; // filter byte
    for (let x = 0; x < w; x++) {
      const px = rowStart + 1 + x * 4;
      const nx = (x + 0.5) / w;
      const ny = (y + 0.5) / h;
      // Rounded square SDF (radius 7/32)
      const dx = Math.max(0, Math.abs(nx - 0.5) - 0.27);
      const dy = Math.max(0, Math.abs(ny - 0.5) - 0.27);
      const dist = Math.hypot(dx, dy);
      const radius = 0.21;
      if (dist <= radius + 0.025) {
        const edgeAlpha = dist <= radius ? 1 : Math.max(0, 1 - (dist - radius) / 0.025);
        // Gradient #007aff -> #5856d6 -> #af52de
        const t = Math.min(1, Math.max(0, (nx + ny) * 0.5));
        let r = Math.round(0 + t * 145);
        let g = Math.round(122 - t * 38);
        let b = Math.round(255 - t * 33);
        // White play triangle inside
        const tx = (nx - 0.37) / 0.34;
        const ty = Math.abs(ny - 0.5) / 0.23;
        if (tx >= 0 && tx <= 1 && ty <= 1 - tx) {
          r = 255;
          g = 255;
          b = 255;
        }
        raw[px] = r;
        raw[px + 1] = g;
        raw[px + 2] = b;
        raw[px + 3] = Math.round(edgeAlpha * 255);
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return nativeImage.createFromBuffer(png);
}

function syncDanmakuVisibility(): void {
  const windowHidden =
    !mainWindow ||
    mainWindow.isDestroyed() ||
    !mainWindow.isVisible() ||
    mainWindow.isMinimized();
  const effectiveHidden = isBossHidden || windowHidden;
  danmakuManager.setRendererHidden(effectiveHidden);
  mainWatchStatsTracker.setWindowVisibility({
    hidden: windowHidden,
    bossHidden: isBossHidden,
  });
  if (!effectiveHidden) {
    emitWatchStatsSnapshotToRenderer(true);
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('livehub:window-visibility', {
        hidden: windowHidden,
        bossHidden: isBossHidden,
      });
    } catch {
      // Ignore if webContents is not ready yet
    }
  }
}

function showMainWindow(): void {
  if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
  if (isBossHidden) {
    isBossHidden = false;
    mainWindow.webContents.send('livehub:boss-toggled', false);
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  syncDanmakuVisibility();
  updateTrayMenu();
}

function updateTrayMenu(): void {
  if (!tray) return;
  const bossShortcutLabel = formatBossKeyShortcut(currentBossShortcut, process.platform) || '无';
  const visible = Boolean(
    mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized() && !isBossHidden
  );
  const menu = Menu.buildFromTemplate([
    {
      label: visible ? '隐藏到托盘' : '显示 YourOwn Live 主窗口',
      click: () => {
        if (visible) {
          mainWindow?.hide();
          updateTrayMenu();
        } else {
          showMainWindow();
        }
      },
    },
    {
      label: isBossHidden ? `退出老板键恢复 (${bossShortcutLabel})` : `老板键一键静音隐藏 (${bossShortcutLabel})`,
      click: () => {
        toggleBossMode();
      },
    },
    {
      label: miniWindowController?.getState().active ? '返回主窗口（退出小窗）' : '小窗播放',
      click: () => {
        showMainWindow();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('livehub:tray-action', 'toggle-mini-window');
        }
      },
    },
    {
      label: '全局静音 / 恢复声音',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('livehub:tray-action', 'toggle-mute');
        }
      },
    },
    {
      label: '大屏投屏与手机遥控',
      click: () => {
        showMainWindow();
        void miniWindowController?.setMiniMode(false).finally(() => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('livehub:tray-action', 'open-cast');
          }
        });
      },
    },
    {
      label: '观看时长统计',
      click: () => {
        showMainWindow();
        void miniWindowController?.setMiniMode(false).finally(() => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('livehub:tray-action', 'open-watch-stats');
          }
        });
      },
    },
    {
      label: '账号管理与诊断日志',
      click: () => {
        showMainWindow();
        void miniWindowController?.setMiniMode(false).finally(() => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('livehub:tray-action', 'open-settings');
          }
        });
      },
    },
    { type: 'separator' },
    {
      label: '退出 YourOwn Live',
      click: () => {
        void shutdownAndExit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray(): void {
  if (tray) return;
  try {
    const icon = createTrayIconImage();
    if (isMac) {
      const menuBarIcon = icon.resize({ width: 16, height: 16, quality: 'best' });
      menuBarIcon.addRepresentation({ scaleFactor: 2, buffer: icon.toPNG() });
      tray = new Tray(menuBarIcon);
    } else {
      tray = new Tray(icon);
      tray.on('click', () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (isBossHidden || !mainWindow.isVisible() || mainWindow.isMinimized()) {
          showMainWindow();
        } else {
          mainWindow.focus();
        }
      });
    }
    tray.setToolTip('YourOwn Live — 打造你的纯净无广告直播看播台');
    updateTrayMenu();
  } catch (err) {
    recordDiagnostic(
      'warn',
      'window',
      `系统托盘初始化失败：${err instanceof Error ? err.message : String(err)}`
    );
  }
}

function applyWindowChrome(mode: 'normal' | 'mini', isDark = currentWindowDarkTheme): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.setBackgroundColor(mode === 'mini' ? '#000000' : (isDark ? '#0c0c0f' : '#f3f3f6'));
    if (!isMac) {
      mainWindow.setTitleBarOverlay({
        color: '#00000000',
        symbolColor: mode === 'mini' ? '#ececef' : (isDark ? '#ececef' : '#18181b'),
        height: mode === 'mini' ? 30 : 48,
      });
    }
  } catch {
    // Ignore on unsupported platforms
  }
}

function exitPlayerWindowFullscreenNow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (playerWindowFullscreen === 'reentering') {
    playerWindowFullscreen = 'leaving';
  } else if (playerWindowFullscreen === 'active') {
    playerWindowFullscreen = 'leaving';
    mainWindow.setFullScreen(false);
  }
}

function ensureMiniWindowController(): MiniWindowController {
  if (miniWindowController) return miniWindowController;
  miniWindowController = new MiniWindowController({
    isMac,
    isAvailable: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
    isFullScreen: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreen()),
    isPlayerFullScreen: () => playerWindowFullscreen !== null,
    exitPlayerFullScreen: () => exitPlayerWindowFullscreenNow(),
    waitForLeaveFullScreen: (timeoutMs) =>
      new Promise<boolean>((resolve) => {
        const win = mainWindow;
        if (!win || win.isDestroyed() || !win.isFullScreen()) {
          resolve(true);
          return;
        }
        let settled = false;
        const finish = (left: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (!win.isDestroyed()) {
            win.removeListener('leave-full-screen', onLeave);
          }
          resolve(left);
        };
        const onLeave = () => finish(true);
        const timer = setTimeout(() => {
          finish(!win.isDestroyed() && !win.isFullScreen());
        }, timeoutMs);
        win.once('leave-full-screen', onLeave);
      }),
    isFullScreenable: () =>
      Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreenable()),
    setFullScreenable: (flag) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setFullScreenable(flag);
    },
    isMaximized: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximized()),
    isMinimized: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMinimized()),
    isVisible: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
    unmaximize: () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.unmaximize();
    },
    waitForUnmaximize: (timeoutMs) =>
      new Promise<boolean>((resolve) => {
        const win = mainWindow;
        if (!win || win.isDestroyed() || !win.isMaximized()) {
          resolve(true);
          return;
        }
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (!win.isDestroyed()) {
            win.removeListener('unmaximize', onUnmax);
          }
          resolve(ok);
        };
        const onUnmax = () => finish(true);
        const timer = setTimeout(() => {
          finish(!win.isDestroyed() && !win.isMaximized());
        }, timeoutMs);
        win.once('unmaximize', onUnmax);
      }),
    maximize: () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.maximize();
    },
    getBounds: () => mainWindow!.getBounds(),
    getNormalBounds: () => mainWindow!.getNormalBounds(),
    setBounds: (b) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setBounds(b, false);
    },
    setMinimumSize: (w, h) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setMinimumSize(w, h);
    },
    isAlwaysOnTop: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isAlwaysOnTop()),
    setAlwaysOnTop: (flag, level = 'floating') => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setAlwaysOnTop(flag, level);
      }
    },
    isMaximizable: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximizable()),
    setMaximizable: (flag) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setMaximizable(flag);
    },
    isMinimizable: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMinimizable()),
    setMinimizable: (flag) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setMinimizable(flag);
    },
    setWindowButtonVisibility: (visible) => {
      if (isMac && mainWindow && !mainWindow.isDestroyed() && typeof mainWindow.setWindowButtonVisibility === 'function') {
        mainWindow.setWindowButtonVisibility(visible);
      }
    },
    setAspectRatio: (ratio) => {
      if (mainWindow && !mainWindow.isDestroyed() && typeof mainWindow.setAspectRatio === 'function') {
        mainWindow.setAspectRatio(ratio);
      }
    },
    applyWindowChrome: (mode) => applyWindowChrome(mode, currentWindowDarkTheme),
    getCurrentDisplayWorkArea: () => {
      const refBounds = mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : { x: 0, y: 0, width: 1280, height: 720 };
      return screen.getDisplayMatching(refBounds).workArea;
    },
    getAllDisplayWorkAreas: () => screen.getAllDisplays().map((d) => d.workArea),
    getSavedMiniBounds: () => latestMiniWindowBounds,
    saveMiniBounds: (b) => {
      latestMiniWindowBounds = b;
    },
    onStateChanged: (nextState: MiniWindowState) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        try {
          mainWindow.webContents.send('livehub:mini-mode-changed', nextState);
        } catch {
          // Ignore if webContents is not ready
        }
      }
      updateTrayMenu();
    },
  });
  return miniWindowController;
}

const handleDisplayMetricsChange = () => {
  miniWindowController?.ensureMiniBoundsVisible();
};

function captureWindowBounds(): void {
  if (!stateAuthority || !mainWindow || mainWindow.isDestroyed()) return;
  if (miniWindowController?.canCaptureMiniBounds()) {
    miniWindowController.captureCurrentMiniBounds();
    return;
  }
  if (miniWindowController && !miniWindowController.canCaptureNormalBounds()) {
    return;
  }
  if (mainWindow.isFullScreen() || mainWindow.isMinimized()) return;
  const isMaximized = mainWindow.isMaximized();
  const b = isMaximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
  latestWindowBounds = {
    x: b.x,
    y: b.y,
    width: Math.max(NORMAL_WINDOW_MIN_WIDTH, b.width),
    height: Math.max(NORMAL_WINDOW_MIN_HEIGHT, b.height),
    isMaximized,
  };
}

function scheduleBoundsPersist(): void {
  captureWindowBounds();
  if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
  boundsSaveTimer = setTimeout(() => {
    boundsSaveTimer = null;
    const auth = stateAuthority?.getState() ?? lastSavedState;
    if (auth && !isQuitting) {
      void writeAuthoritativeStateToDisk(auth);
    }
  }, 600);
}

function validateSavedBounds(saved?: WindowBounds): WindowBounds {
  const fallback: WindowBounds = { width: 1480, height: 920, isMaximized: false };
  if (!saved || !Number.isFinite(saved.width) || !Number.isFinite(saved.height)) {
    return fallback;
  }
  const width = Math.max(980, Math.round(saved.width));
  const height = Math.max(620, Math.round(saved.height));
  if (typeof saved.x === 'number' && typeof saved.y === 'number') {
    const displays = screen.getAllDisplays();
    const visibleOnAny = displays.some((d) => {
      const wa = d.workArea;
      return (
        saved.x! + width > wa.x + 80 &&
        saved.x! < wa.x + wa.width - 80 &&
        saved.y! + height > wa.y + 60 &&
        saved.y! < wa.y + wa.height - 60
      );
    });
    if (visibleOnAny) {
      return {
        x: Math.round(saved.x),
        y: Math.round(saved.y),
        width,
        height,
        isMaximized: Boolean(saved.isMaximized),
      };
    }
  }
  return { width, height, isMaximized: Boolean(saved.isMaximized) };
}

async function shutdownAndExit(): Promise<void> {
  if (isQuitting) return;
  isQuitting = true;
  statePersistence.pauseRetries();
  void cancelActiveUpdateDownload();

  // Finish any active recording so the file is finalized rather than left as
  // a part file. Bounded so a wedged writer cannot block quitting forever.
  try {
    await stopAllRecordings(5000);
  } catch {
    // best effort: startup recovery handles anything left behind
  }

  if (boundsSaveTimer) {
    clearTimeout(boundsSaveTimer);
    boundsSaveTimer = null;
  }
  if (authSyncTimer) {
    clearTimeout(authSyncTimer);
    authSyncTimer = null;
  }

  captureWindowBounds();

  // Ask renderer to flush any unsaved state and await its acknowledgement before closing
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      const ackPromise = new Promise<void>((resolve) => {
        beforeCloseAckResolver = resolve;
      });
      mainWindow.webContents.send('livehub:before-close');
      await Promise.race([
        ackPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 2500)),
      ]);
    } catch {
      // Ignore
    } finally {
      beforeCloseAckResolver = null;
    }
  }

  if (castServer) {
    await castServer.shutdown().catch(() => {});
  }
  await mainWatchStatsTracker.flushAsync().catch(() => {});
  mainWatchStatsTracker.dispose();

  if (stateAuthority || lastSavedState || statePersistence.isReadOnlyRecovery) {
    await finishStateSaveForQuit(statePersistence, () => {
      const win = mainWindow;
      return win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && !isBossHidden ? win : undefined;
    }, async (result, parent) => {
      const options = {
        type: 'warning' as const,
        title: '状态尚未保存',
        message: result === 'timeout' ? '等待保存超时' : '无法将最新状态写入磁盘',
        detail: '可以重试保存，或放弃本次尚未保存的改动后退出。',
        buttons: ['重试保存', '放弃改动并退出'],
        defaultId: 0,
        cancelId: 0,
      };
      const choice = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
      return choice.response === 0;
    });
  }

  let watchStatsTimeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      watchStatsPersistence.waitForIdle(),
      new Promise<void>((resolve) => { watchStatsTimeout = setTimeout(resolve, 3000); }),
    ]);
  } finally {
    clearTimeout(watchStatsTimeout);
  }

  danmakuManager.stopAll();
  cleanupStreamExtractor();
  globalShortcut.unregisterAll();
  screen.removeListener('display-removed', handleDisplayMetricsChange);
  screen.removeListener('display-metrics-changed', handleDisplayMetricsChange);

  if (tray) {
    try {
      tray.destroy();
    } catch {
      // Ignore
    }
    tray = null;
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide();
  }

  for (const win of Array.from(loginWindows.values())) {
    if (!win.isDestroyed()) win.destroy();
  }
  loginWindows.clear();

  for (const win of Array.from(extraWindows)) {
    if (!win.isDestroyed()) win.destroy();
  }
  extraWindows.clear();

  for (const wc of webContents.getAllWebContents()) {
    try {
      if (wc.getType() === 'webview' && !wc.isDestroyed()) {
        wc.setAudioMuted(true);
        wc.close({ waitForBeforeUnload: false });
      }
    } catch {
      // Ignore already-disposed webContents
    }
  }

  try {
    const liveSession = session.fromPartition(LIVEHUB_PARTITION);
    liveSession.flushStorageData();
    await Promise.race([
      liveSession.cookies.flushStore(),
      new Promise((resolve) => setTimeout(resolve, 350)),
    ]);
  } catch {
    // Ignore storage flush errors during shutdown
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.destroy();
  }
  mainWindow = null;

  app.exit(0);
}

function toggleBossMode(): boolean {
  if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return false;
  if (isBossHidden) {
    showMainWindow();
    return false;
  }
  isBossHidden = true;
  mainWindow.hide();
  syncDanmakuVisibility();
  mainWindow.webContents.send('livehub:boss-toggled', true);
  updateTrayMenu();
  return true;
}

/**
 * Registers the global shortcut that toggles the channel sidebar.
 *
 * Each hotkey owns its own registration: neither this nor the boss key may
 * call `globalShortcut.unregisterAll()`, which would silently disable the
 * other one (and neither is re-registered until the next launch).
 */
function registerSidebarShortcut(shortcut: string): { ok: boolean; error?: string } {
  try {
    if (currentSidebarShortcut) {
      globalShortcut.unregister(currentSidebarShortcut);
      currentSidebarShortcut = '';
    }

    const trimmed = shortcut.trim();
    if (!trimmed) {
      updateTrayMenu();
      return { ok: true };
    }

    const success = globalShortcut.register(trimmed, () => {
      mainWindow?.webContents.send('livehub:toggle-sidebar');
    });
    if (!success) {
      return { ok: false, error: `快捷键 ${trimmed} 注册失败，可能被其他软件占用` };
    }
    currentSidebarShortcut = trimmed;
    updateTrayMenu();
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : '快捷键格式无效',
    };
  }
}

function registerBossShortcut(shortcut: string): { ok: boolean; error?: string } {
  // Claim the new accelerator before releasing the old one. Two reasons:
  // `globalShortcut.unregisterAll()` used to sit here, and since this function
  // runs again whenever the boss key is changed at runtime, it silently took
  // the sidebar toggle (Alt+S) with it — nothing re-registers that one until
  // the next launch. And registering first means a rejected or conflicting
  // accelerator leaves the previous key working instead of leaving us with none.
  const previous = currentBossShortcut;
  const trimmed = shortcut.trim();
  try {
    if (trimmed === previous) {
      updateTrayMenu();
      return { ok: true };
    }
    if (!trimmed) {
      if (previous) globalShortcut.unregister(previous);
      currentBossShortcut = '';
      updateTrayMenu();
      return { ok: true };
    }
    const success = globalShortcut.register(trimmed, () => {
      toggleBossMode();
    });
    if (!success) {
      const label = formatBossKeyShortcut(trimmed, process.platform);
      return { ok: false, error: `快捷键 ${label} 注册失败，可能被其他软件占用` };
    }
    if (previous) globalShortcut.unregister(previous);
    currentBossShortcut = trimmed;
    updateTrayMenu();
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : '快捷键格式无效',
    };
  }
}

function openReleasePage(): Promise<boolean> {
  return openSafeExternalUrl(RELEASES_PAGE_URL);
}

function configureApplicationMenu(): void {
  if (!isMac) {
    Menu.setApplicationMenu(null);
    return;
  }

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { label: '在 GitHub Releases 查看更新', click: () => void openReleasePage() },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu', label: '编辑' },
    {
      role: 'windowMenu',
      label: '窗口',
      submenu: [
        { label: '显示主窗口', click: showMainWindow },
        { type: 'separator' },
        { role: 'minimize' },
        { role: 'zoom' },
        { role: 'togglefullscreen' },
        { role: 'close' },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ]));
}

function createMainWindow(initialState: PersistedState): void {
  const bounds = validateSavedBounds(latestWindowBounds ?? initialState.settings.windowBounds);
  const startDark = initialState.settings.theme === 'dark';
  currentWindowDarkTheme = startDark;
  playerWindowFullscreen = null;
  ensureMiniWindowController();

  mainWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 980,
    minHeight: 620,
    title: 'YourOwn Live — 打造你的纯净无广告直播看播台',
    icon: createTrayIconImage(256),
    backgroundColor: startDark ? '#0c0c0f' : '#f3f3f6',
    titleBarStyle: 'hidden',
    ...(isMac
      ? { trafficLightPosition: { x: 14, y: 17 } }
      : {
          titleBarOverlay: {
            color: '#00000000',
            symbolColor: startDark ? '#ececef' : '#18181b',
            height: 48,
          },
        }),
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      backgroundThrottling: false,
    },
  });

  if (bounds.isMaximized) {
    mainWindow.maximize();
  }
  captureWindowBounds();

  mainWindow.on('resize', scheduleBoundsPersist);
  mainWindow.on('move', scheduleBoundsPersist);
  mainWindow.on('maximize', scheduleBoundsPersist);
  mainWindow.on('unmaximize', () => {
    miniWindowController?.handleNativeUnmaximize();
    scheduleBoundsPersist();
  });
  mainWindow.on('enter-full-screen', () => {
    miniWindowController?.handleUnexpectedFullScreenEnter();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('livehub:fullscreen-changed', true);
    }
  });
  mainWindow.on('leave-full-screen', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (playerWindowFullscreen === 'reentering') {
      // macOS 的退出动画完成后，再处理播放器发起的下一次全屏。
      playerWindowFullscreen = 'active';
      mainWindow.setFullScreen(true);
      return;
    }
    playerWindowFullscreen = null;
    miniWindowController?.handleFullScreenLeave();
    mainWindow.webContents.send('livehub:fullscreen-changed', false);
  });
  mainWindow.on('show', () => {
    syncDanmakuVisibility();
    updateTrayMenu();
  });
  mainWindow.on('hide', () => {
    syncDanmakuVisibility();
    updateTrayMenu();
  });
  mainWindow.on('minimize', () => {
    syncDanmakuVisibility();
    updateTrayMenu();
  });
  mainWindow.on('restore', () => {
    miniWindowController?.ensureMiniBoundsVisible();
    syncDanmakuVisibility();
    updateTrayMenu();
  });

  mainWindow.once('ready-to-show', () => {
    if (isQuitting) return;
    mainWindow?.show();
    mainWindow?.focus();
    captureWindowBounds();
    updateTrayMenu();
  });

  mainWindow.webContents.on('did-finish-load', () => {
    syncDanmakuVisibility();
  });

  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[YourOwn Live] did-fail-load:', code, desc, url);
    recordDiagnostic('error', 'window', `页面加载失败 (${code}): ${desc}`);
  });

  // Enforce strict <webview> security sandbox on attachment & isolate zoom per pane
  const isCaseInsensitiveFs = process.platform === 'win32' || process.platform === 'darwin';
  const canonFsPath = (p: string) => {
    const norm = path.normalize(p);
    return isCaseInsensitiveFs ? norm.toLowerCase() : norm;
  };
  const allowedPreloadPaths = new Set([
    canonFsPath(path.join(__dirname, 'webview-preload.js')),
    canonFsPath(
      path.join(__dirname.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1'), 'webview-preload.js')
    ),
  ]);
  const pendingWebviewMeta: Array<{ isFreeWeb: boolean; isMobile: boolean }> = [];
  mainWindow.webContents.on('will-attach-webview', (attachEvent, webPreferences, params) => {
    const targetSrc = String(params?.src || '').trim();
    if (targetSrc && targetSrc !== 'about:blank' && !/^https?:\/\//i.test(targetSrc)) {
      attachEvent.preventDefault();
      recordDiagnostic('warn', 'window', `已拦截非 HTTP(S) Webview 加载请求：${targetSrc.slice(0, 64)}`);
      return;
    }

    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.webSecurity = true;
    webPreferences.sandbox = true;

    if (webPreferences.preload) {
      if (!allowedPreloadPaths.has(canonFsPath(webPreferences.preload))) {
        delete webPreferences.preload;
      }
    }

    const isFreeWeb = !webPreferences.preload;
    const isMobile = /iPhone|Mobile/i.test(params?.useragent || '');
    pendingWebviewMeta.push({ isFreeWeb, isMobile });
  });
  mainWindow.webContents.on('did-attach-webview', (_event, guestContents) => {
    const meta = pendingWebviewMeta.shift();
    try {
      if (typeof guestContents.setZoomMode === 'function') {
        guestContents.setZoomMode('isolated');
      }
    } catch {
      // Ignore if unsupported
    }
    if (meta?.isFreeWeb) {
      freeWebContentsIds.add(guestContents.id);
      setMobileWebContentsFlag(
        guestContents.id,
        Boolean(meta.isMobile || /iPhone|Mobile/i.test(guestContents.getUserAgent() || ''))
      );
    }
  });

  const attachMiniWindowLifecycle = (win: BrowserWindow) => {
    win.webContents.on(
      'did-start-navigation',
      (details, _url, isInPlace, isMainFrame) => {
        if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? isInPlace)) {
          void miniWindowController?.handleRendererReset();
        }
      }
    );
    win.webContents.on('render-process-gone', () => {
      void miniWindowController?.handleRendererReset();
    });
    win.on('closed', () => {
      miniWindowController?.handleWindowClosed();
    });
  };
  attachMiniWindowLifecycle(mainWindow);

  mainWindow.webContents.on(
    'did-start-navigation',
    (details, _url, isInPlace, isMainFrame) => {
      if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? isInPlace)) {
        invalidateMainFrameSends();
        mainWatchStatsTracker.clearInactiveSlotsFrom(0);
        danmakuManager.releaseDesktopLeases();
      }
    }
  );

  mainWindow.webContents.on('render-process-gone', () => {
    invalidateMainFrameSends();
    mainWatchStatsTracker.clearInactiveSlotsFrom(0);
    danmakuManager.releaseDesktopLeases();
  });

  mainWindow.on('close', (event) => {
    event.preventDefault();
    if (isQuitting) return;
    if (isMac) {
      mainWindow?.hide();
    } else {
      void shutdownAndExit();
    }
  });

  mainWindow.on('closed', () => {
    invalidateMainFrameSends();
    mainWatchStatsTracker.clearInactiveSlotsFrom(0);
    danmakuManager.releaseDesktopLeases();
    mainWindow = null;
    if (!isMac && !isQuitting) {
      void shutdownAndExit();
    }
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    void mainWindow.loadURL(devServerUrl).catch((err) => {
      console.error('[YourOwn Live] loadURL failed:', err);
    });
  } else {
    void mainWindow
      .loadFile(path.join(__dirname, '../../dist/index.html'))
      .catch((err) => {
        console.error('[YourOwn Live] loadFile failed:', err);
      });
  }
}

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-prevent-unload', (unloadEvent) => {
    unloadEvent.preventDefault();
  });

  if (contents.getType() === 'webview') {
    const existingUa = contents.getUserAgent();
    if (!existingUa || existingUa.includes('Electron/')) {
      contents.setUserAgent(DEFAULT_UA);
    }

    try {
      if (typeof contents.setZoomMode === 'function') {
        contents.setZoomMode('isolated');
      }
    } catch {
      // Ignore if unsupported
    }

    contents.once('destroyed', () => {
      freeWebContentsIds.delete(contents.id);
      setMobileWebContentsFlag(contents.id, false);
    });

    // Allow Escape inside a focused <webview> to exit mini mode cleanly without intercepting normal text / IME input
    contents.on('before-input-event', (_inputEvent, input) => {
      if (
        input.type === 'keyDown' &&
        !input.isAutoRepeat &&
        !input.isComposing &&
        input.key === 'Escape' &&
        !input.control &&
        !input.meta &&
        !input.alt &&
        !input.shift &&
        miniWindowController?.getState().active
      ) {
        void miniWindowController.setMiniMode(false);
      }
    });

    // Block custom desktop client protocol launches & prevent offline Douyin room from jumping to plaza
    contents.on('will-navigate', (navEvent, navigationUrl) => {
      try {
        const parsed = new URL(navigationUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          navEvent.preventDefault();
          return;
        }
        if (freeWebContentsIds.has(contents.id)) {
          return;
        }
        // Prevent Douyin offline room (live.douyin.com/{digits}) from redirecting to live plaza (live.douyin.com/)
        const currentUrl = contents.getURL();
        if (currentUrl) {
          const cur = new URL(currentUrl);
          const curIsDouyinRoom =
            cur.hostname.includes('live.douyin.com') && /^\/\d+\/?$/.test(cur.pathname);
          const nextIsDouyinPlaza =
            parsed.hostname.includes('live.douyin.com') &&
            (parsed.pathname === '/' || parsed.pathname === '' || parsed.pathname.startsWith('/category'));
          if (curIsDouyinRoom && nextIsDouyinPlaza) {
            navEvent.preventDefault();
          }
        }
      } catch {
        navEvent.preventDefault();
      }
    });

    // Intercept window.open inside webview: allow login/auth popups, navigate in-place for free-web panes
    contents.setWindowOpenHandler((details) => {
      const { url, referrer } = details;
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { action: 'deny' };
        }
        const currentHref = contents.getURL();
        const loadOpts =
          referrer && referrer.url
            ? { httpReferrer: referrer }
            : currentHref && /^https?:/i.test(currentHref)
              ? { httpReferrer: currentHref }
              : undefined;
        const currentPlatform = detectPlatformFromUrl(currentHref) ?? undefined;
        const authCheck = classifyTrustedAuthPopupUrl(url, currentPlatform);
        if (freeWebContentsIds.has(contents.id)) {
          if (authCheck.allowed && authCheck.isThirdPartyOAuth) {
            openAuthPopupWindow(url, '第三方快捷授权登录', authCheck.platform, true);
            return { action: 'deny' };
          }
          // In free-web mode (e.g., Bilibili video cards with target="_blank"), open seamlessly in-place with Referer preserved
          setImmediate(() => {
            if (!contents.isDestroyed()) {
              void contents.loadURL(url, loadOpts).catch(() => {});
            }
          });
          return { action: 'deny' };
        }
        if (authCheck.allowed) {
          openAuthPopupWindow(
            url,
            authCheck.isThirdPartyOAuth ? '第三方快捷授权登录' : undefined,
            authCheck.platform,
            authCheck.isThirdPartyOAuth
          );
          return { action: 'deny' };
        }
        // Navigate in-place if it's a valid live room link, deny random promo tabs
        if (
          /(?:^|\.)(?:huya\.com|douyu\.com|bilibili\.com|douyin\.com|xiaohongshu\.com)$/i.test(
            parsed.hostname
          )
        ) {
          setImmediate(() => {
            if (!contents.isDestroyed()) {
              void contents.loadURL(url, loadOpts).catch(() => {});
            }
          });
        }
        return { action: 'deny' };
      } catch {
        return { action: 'deny' };
      }
    });

    // Native right-click menu for free-web panes (sites with custom menus like Bilibili player preventDefault automatically)
    contents.on('context-menu', (_ev, params) => {
      if (!freeWebContentsIds.has(contents.id) || contents.isDestroyed()) return;
      const template: Electron.MenuItemConstructorOptions[] = [];
      const hasLink = Boolean(params.linkURL && /^https?:\/\//i.test(params.linkURL));
      if (hasLink) {
        template.push(
          {
            label: '在当前分屏打开链接',
            click: () => {
              if (!contents.isDestroyed()) {
                const cur = contents.getURL();
                void contents
                  .loadURL(
                    params.linkURL,
                    cur && /^https?:/i.test(cur) ? { httpReferrer: cur } : undefined
                  )
                  .catch(() => {});
              }
            },
          },
          {
            label: '在系统浏览器打开链接',
            click: () => {
              void openSafeExternalUrl(params.linkURL);
            },
          },
          {
            label: '复制链接地址',
            click: () => {
              void clipboard.writeText(params.linkURL).catch(() => {});
            },
          },
          { type: 'separator' }
        );
      }

      if (params.isEditable) {
        template.push(
          { label: '剪切', role: 'cut', enabled: params.editFlags.canCut },
          { label: '复制', role: 'copy', enabled: params.editFlags.canCopy },
          { label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste },
          { label: '全选', role: 'selectAll', enabled: params.editFlags.canSelectAll },
          { type: 'separator' }
        );
      } else if (params.selectionText?.trim()) {
        template.push(
          { label: '复制选中内容', role: 'copy' },
          { type: 'separator' }
        );
      }

      template.push(
        {
          label: '后退',
          enabled: contents.navigationHistory.canGoBack(),
          click: () => {
            if (!contents.isDestroyed() && contents.navigationHistory.canGoBack()) {
              contents.navigationHistory.goBack();
            }
          },
        },
        {
          label: '前进',
          enabled: contents.navigationHistory.canGoForward(),
          click: () => {
            if (!contents.isDestroyed() && contents.navigationHistory.canGoForward()) {
              contents.navigationHistory.goForward();
            }
          },
        },
        {
          label: '刷新页面',
          click: () => {
            if (!contents.isDestroyed()) contents.reload();
          },
        }
      );

      const curUrl = contents.getURL();
      if (curUrl && /^https?:\/\//i.test(curUrl)) {
        template.push(
          { type: 'separator' },
          {
            label: '复制当前网址',
            click: () => {
              void clipboard.writeText(curUrl).catch(() => {});
            },
          },
          {
            label: '在系统浏览器打开当前页',
            click: () => {
              void openSafeExternalUrl(curUrl);
            },
          }
        );
      }

      const menu = Menu.buildFromTemplate(template);
      menu.popup({ window: mainWindow ?? undefined });
    });
  }
});

const streamHostReferers = new Map<string, string>();

const KNOWN_STREAM_REFERERS: Array<[RegExp, string]> = [
  [/(bilivideo\.(com|cn)|smtcdns\.net|hdslb\.com)$/i, 'https://live.bilibili.com/'],
  [/(huya\.com|msstatic\.com|hycdn\.cn)$/i, 'https://www.huya.com/'],
  [/(douyucdn\.cn|douyucdn2\.cn|edgesrv\.com|akmcdn\.com|bytefcdn)/i, 'https://www.douyu.com/'],
  [/(douyincdn\.com|douyinpic\.com|douyinliving\.com|amemv\.com|snssdk\.com|bytecdn\.cn|ibytedtos\.com)/i, 'https://live.douyin.com/'],
  [/^(?:live(?:-source[\w-]*)?|live-i\d*|sns-avatar[\w-]*|sns-na[\w-]*)\.xhscdn\.com$/i, 'https://www.xiaohongshu.com/'],
];

function registerStreamHost(streamUrl: string | undefined, referer: string, baseUrl?: string): void {
  if (!streamUrl || !referer) return;
  try {
    const u = baseUrl ? new URL(streamUrl, baseUrl) : new URL(streamUrl);
    if (u.hostname) {
      const host = u.hostname.toLowerCase();
      if (streamHostReferers.size > 160 && !streamHostReferers.has(host)) {
        const firstKey = streamHostReferers.keys().next().value;
        if (firstKey) streamHostReferers.delete(firstKey);
      }
      streamHostReferers.set(host, referer);
    }
  } catch {
    // Ignore malformed URLs
  }
}

function matchStreamReferer(rawUrl: string): string | null {
  // Fast-path host extraction without allocating a full URL object on every request
  let start = 0;
  if (rawUrl.startsWith('https://')) start = 8;
  else if (rawUrl.startsWith('http://')) start = 7;
  else return null;

  let end = rawUrl.indexOf('/', start);
  if (end === -1) end = rawUrl.length;
  const colonIdx = rawUrl.indexOf(':', start);
  if (colonIdx !== -1 && colonIdx < end) end = colonIdx;
  if (end <= start) return null;

  const host = rawUrl.slice(start, end).toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1') return null;

  const exact = streamHostReferers.get(host);
  if (exact) return exact;
  for (const [re, ref] of KNOWN_STREAM_REFERERS) {
    if (re.test(host)) return ref;
  }
  return null;
}

function configureDirectStreamNetworking(): void {
  const defaultSes = session.defaultSession;

  defaultSes.setPermissionCheckHandler((_wc, permission) => isAllowedSessionPermission(permission));
  defaultSes.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(isAllowedSessionPermission(permission));
  });

  defaultSes.webRequest.onBeforeSendHeaders(
    { urls: ['http://*/*', 'https://*/*'] },
    (details, callback) => {
      const ref = matchStreamReferer(details.url);
      if (!ref) {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }
      const headers = { ...details.requestHeaders };
      // Strip Origin (file:// / localhost) so live CDNs do not reject with 403
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'origin' || key.toLowerCase() === 'referer') {
          delete headers[key];
        }
      }
      headers['Referer'] = ref;
      headers['User-Agent'] = DEFAULT_UA;
      callback({ requestHeaders: headers });
    }
  );

  defaultSes.webRequest.onHeadersReceived(
    { urls: ['http://*/*', 'https://*/*'] },
    (details, callback) => {
      const ref = matchStreamReferer(details.url);
      if (!ref) {
        callback({ responseHeaders: details.responseHeaders });
        return;
      }
      const responseHeaders = { ...(details.responseHeaders || {}) };

      // Propagate referer across 301/302 CDN edge redirects
      if (details.statusCode >= 300 && details.statusCode < 400) {
        for (const [k, v] of Object.entries(responseHeaders)) {
          if (k.toLowerCase() === 'location' && Array.isArray(v) && v[0]) {
            registerStreamHost(v[0], ref, details.url);
          }
        }
      }

      for (const key of Object.keys(responseHeaders)) {
        if (key.toLowerCase().startsWith('access-control-allow-')) {
          delete responseHeaders[key];
        }
      }
      responseHeaders['Access-Control-Allow-Origin'] = ['*'];
      responseHeaders['Access-Control-Allow-Methods'] = ['GET, HEAD, OPTIONS'];
      responseHeaders['Access-Control-Allow-Headers'] = ['*'];
      responseHeaders['Access-Control-Expose-Headers'] = ['*'];
      callback({ responseHeaders });
    }
  );
}

app.whenReady().then(async () => {
  getNativeCore();
  configureLiveSession();
  configureDirectStreamNetworking();

  const initialState = await loadPersistedState() ?? createDefaultState();
  await mainWatchStatsTracker.hydrate();

  // Promote any recording left behind by a crash. The renderer shows the notice
  // once it mounts; without this call the .part files would linger forever.
  cachedRecordDir = initialState.settings.recordDir;
  setRecordDir(cachedRecordDir);
  try {
    pendingRecordingRecovery = recoverPendingRecordings();
  } catch {
    pendingRecordingRecovery = [];
  }
  if (isQuitting) return;
  currentBossShortcut = resolveBossKeyShortcut(initialState.settings.bossKeyShortcut);
  registerBossShortcut(currentBossShortcut);

  // Defaults differ per platform (Command vs Control); an explicitly empty
  // string means the user turned the shortcut off, so only a missing value
  // falls back to the default.
  const configuredSidebarShortcut =
    initialState.settings.sidebarShortcut === undefined
      ? defaultSidebarShortcut(process.platform)
      : initialState.settings.sidebarShortcut;
  if (configuredSidebarShortcut) {
    registerSidebarShortcut(configuredSidebarShortcut);
  }

  const persistLibraryChange = (authority: VersionedStateAuthority, changed: boolean) =>
    changed || statePersistence.hasFailed
      ? writeAuthoritativeStateToDisk(authority.getState(), changed)
      : statePersistence.waitForIdle();

  async function applyLibraryOperation(op: ChannelLibraryOperation) {
    const authority = stateAuthority;
    if (!authority || statePersistence.isReadOnlyRecovery) throw new Error('状态文件处于只读恢复模式');
    if (op.type === 'enrich-channel-meta' && op.expectedTargetVersion !== undefined &&
        !liveStatuses.isCurrentTargetVersion(op.channelId, op.expectedTargetVersion)) {
      return { ok: false, snapshot: authority.getLibrarySnapshot(), error: '频道直播目标已变更' };
    }
    return applyAuthoritativeLibraryOperation(authority, op, (snapshot) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('livehub:library-sync', snapshot);
      }
      liveStatuses.setChannels(snapshot.channels);
      castServer?.notifyLibrarySynced(snapshot);
    }, changed => persistLibraryChange(authority, changed));
  }

  const refreshLiveStatuses = (ids?: string[]) => liveStatuses.refresh(
    ids ?? stateAuthority?.getState().channels.map(ch => ch.id) ?? []
  );
  let padRefreshTimer: NodeJS.Timeout | undefined;
  castServer = new CastServer({
    resolveLiveInputRestricted: resolveShortLiveInputRestricted,
    applyLibraryOperation,
    replayLibraryOperation: async opId => {
      const authority = stateAuthority;
      if (!authority || statePersistence.isReadOnlyRecovery) return;
      const result = authority.getLibraryOperationReplay(opId);
      if (!result?.ok) return result;
      const persisted = await persistLibraryChange(authority, false).catch(() => false);
      return { ...result, persisted };
    },
    refreshLiveStatuses,
    getAuthSummary: async () => projectPadAuthSummary(await computeAuthStatus()),
    distDir: path.join(__dirname, '../../dist'),
    getDevServerUrl: () => (app.isPackaged ? undefined : process.env.VITE_DEV_SERVER_URL),
    getPersistedState: () => stateAuthority?.getState() ?? lastSavedState ?? initialState,
    resolveStream: async (req) => {
      const liveSession = session.fromPartition(LIVEHUB_PARTITION);
      return resolveDirectStream({ ...req, enforcePublicStreamProbe: true }, liveSession, {
        transportPolicy: req.transportPolicy,
      });
    },
    danmakuManager,
    watchStatsTracker: mainWatchStatsTracker,
    onStatusChanged: (status) => {
      const online = status.listening && status.pairedDevices.some(d => d.role === 'pad' && d.connected);
      if (online && !padRefreshTimer) {
        padRefreshTimer = setInterval(() => {
          void liveStatuses.refreshStale(60_000);
        }, 5_000);
        padRefreshTimer.unref();
      } else if (!online) {
        clearInterval(padRefreshTimer);
        padRefreshTimer = undefined;
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('livehub:cast-status', status);
      }
    },
    onRemoteCommand: (cmd) => {
      if (!stateAuthority || statePersistence.isReadOnlyRecovery) return { ok: false, error: '状态文件处于只读恢复模式' };
      const { changed, ok, error, state } = stateAuthority.applyRemoteCommand(cmd);
      if (changed) {
        void writeAuthoritativeStateToDisk(state, cmd.type !== 'select-slot');
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('livehub:cast-remote-cmd', cmd, state);
        }
      }
      return { ok, error };
    },
  });

  ipcMain.handle('livehub:load-state', async (event) => {
    const loaded = await loadPersistedState();
    if (loaded) {
      cachedRecordDir = loaded.settings.recordDir;
      setRecordDir(cachedRecordDir);
    }
    if (!event.sender.isDestroyed()) {
      event.sender.send('livehub:state-persistence-status', statePersistence.hasFailed);
      event.sender.send('livehub:state-read-only-recovery', statePersistence.isReadOnlyRecovery);
      const packet = liveStatuses.getSnapshot();
      if (packet.statusSeq > 0) event.sender.send('livehub:live-statuses-sync', packet);
    }
    return loaded;
  });
  ipcMain.handle('livehub:apply-library-op', (_event, op: ChannelLibraryOperation) => applyLibraryOperation(op));
  ipcMain.handle('livehub:save-state', async (_event, state: PersistedState) => {
    cachedRecordDir = state.settings.recordDir;
    setRecordDir(cachedRecordDir);
    return savePersistedStateFromDesktop(state);
  });
  ipcMain.handle('livehub:load-watch-stats', async () => watchStatsPersistence.load());
  ipcMain.handle(
    'livehub:save-watch-stats',
    async (_event, stats: WatchStatsStore, options?: WatchStatsSaveOptions) =>
      watchStatsPersistence.save(stats, options)
  );
  ipcMain.handle('livehub:watch-stats-snapshot', async () => {
    await mainWatchStatsTracker.hydrate();
    return mainWatchStatsTracker.getSyncSnapshot();
  });
  ipcMain.handle(
    'livehub:watch-stats-report-slot',
    (_event, slotIndex: number, pane: ActiveWatchPanePayload | null) => {
      if (typeof slotIndex !== 'number' || slotIndex < 0 || slotIndex > 3) return;
      mainWatchStatsTracker.updateSlot(slotIndex, pane);
    }
  );
  ipcMain.handle('livehub:watch-stats-clear-from', (_event, visibleSlotCount: number) => {
    if (typeof visibleSlotCount !== 'number') return;
    mainWatchStatsTracker.clearInactiveSlotsFrom(visibleSlotCount);
  });
  ipcMain.handle(
    'livehub:watch-stats-remove-streamer',
    async (_event, streamerKey: string, memberKeys?: string[]) => {
      await mainWatchStatsTracker.removeStreamerAsync(streamerKey, memberKeys);
      return mainWatchStatsTracker.getSyncSnapshot();
    }
  );
  ipcMain.handle('livehub:watch-stats-clear-all', async () => {
    await mainWatchStatsTracker.clearAllAsync();
    return mainWatchStatsTracker.getSyncSnapshot();
  });
  ipcMain.handle('livehub:watch-stats-import', async (_event, store: WatchStatsStore) => {
    await mainWatchStatsTracker.importValidatedStoreAsync(store);
    return mainWatchStatsTracker.getSyncSnapshot();
  });
  ipcMain.handle('livehub:watch-stats-flush', async () => mainWatchStatsTracker.flushAsync());
  ipcMain.handle('livehub:ack-before-close', () => {
    beforeCloseAckResolver?.();
    beforeCloseAckResolver = null;
  });

  ipcMain.handle('livehub:set-always-on-top', (_event, flag: boolean) => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const desired = Boolean(flag);
    if (miniWindowController?.isMiniChromeActive()) {
      miniWindowController.updateNormalAlwaysOnTop(desired);
      return desired;
    }
    mainWindow.setAlwaysOnTop(desired, 'screen-saver');
    return mainWindow.isAlwaysOnTop();
  });

  ipcMain.handle('livehub:set-player-window-fullscreen', async (_event, flag: boolean) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (flag) {
      if (miniWindowController?.isMiniChromeActive()) {
        await miniWindowController.setMiniMode(false);
        if (!mainWindow || mainWindow.isDestroyed()) return;
      }
      if (playerWindowFullscreen === 'leaving') {
        playerWindowFullscreen = 'reentering';
      } else if (playerWindowFullscreen === null && !mainWindow.isFullScreen()) {
        // 只记录播放器发起的窗口全屏，保留用户已经开启的系统全屏。
        playerWindowFullscreen = 'active';
        mainWindow.setFullScreen(true);
      }
    } else {
      exitPlayerWindowFullscreenNow();
    }
  });

  ipcMain.handle('livehub:set-mini-mode', async (event, enabled: boolean, slotIndex?: number) => {
    if (
      isQuitting ||
      !mainWindow ||
      mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      return miniWindowController?.getState() ?? createInitialMiniWindowState();
    }
    const ctrl = ensureMiniWindowController();
    return ctrl.setMiniMode(Boolean(enabled), slotIndex);
  });

  ipcMain.handle('livehub:get-mini-mode-state', (event) => {
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      return createInitialMiniWindowState();
    }
    return ensureMiniWindowController().getState();
  });

  ipcMain.handle('livehub:set-mini-always-on-top', (event, flag: boolean) => {
    if (
      isQuitting ||
      !mainWindow ||
      mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      return miniWindowController?.getState() ?? createInitialMiniWindowState();
    }
    return ensureMiniWindowController().setMiniAlwaysOnTop(Boolean(flag));
  });

  ipcMain.handle('livehub:get-window-visibility', () => {
    const hidden =
      !mainWindow ||
      mainWindow.isDestroyed() ||
      !mainWindow.isVisible() ||
      mainWindow.isMinimized();
    return { hidden, bossHidden: isBossHidden };
  });

  ipcMain.handle('livehub:toggle-boss-hide', () => toggleBossMode());

  ipcMain.handle('livehub:set-boss-key', (_event, shortcut: string) =>
    registerBossShortcut(shortcut)
  );

  ipcMain.handle('livehub:open-login', (_event, platform: PlatformId) => {
    const meta = PLATFORMS[platform];
    if (!meta) return;
    openAuthPopupWindow(
      meta.loginUrl,
      `${meta.name} — 扫码/账号登录（Cookie 本地持久化）`,
      platform
    );
  });

  ipcMain.handle('livehub:get-auth-status', async () => computeAuthStatus());

  ipcMain.handle('livehub:douyu-follow-overview', (_event, force?: boolean) =>
    douyuFollowService.getOverview(Boolean(force))
  );
  ipcMain.handle('livehub:douyu-follow-group', (_event, gid: string, page?: number, force?: boolean) =>
    douyuFollowService.getGroupMembers(
      String(gid ?? ''),
      typeof page === 'number' && page >= 1 ? Math.floor(page) : 1,
      Boolean(force)
    )
  );
  ipcMain.handle('livehub:douyu-follow-recent', (_event, page?: number, force?: boolean) =>
    douyuFollowService.getRecentVisits(
      typeof page === 'number' && page >= 1 ? Math.floor(page) : 1,
      Boolean(force)
    )
  );

  ipcMain.handle('livehub:clear-cookies', async (_event, platform?: PlatformId) => {
    const liveSession = session.fromPartition(LIVEHUB_PARTITION);
    if (!platform) {
      await liveSession.clearStorageData({ storages: ['cookies'] });
      return computeAuthStatus();
    }
    const meta = PLATFORMS[platform];
    if (!meta) return computeAuthStatus();
    const cookies = await liveSession.cookies.get({});
    for (const cookie of cookies) {
      const domain = (cookie.domain?.replace(/^\./, '') || '').toLowerCase();
      if (meta.domainPatterns.some((pattern) => cookieDomainMatches(domain, pattern))) {
        const scheme = cookie.secure ? 'https' : 'http';
        const cookieUrl = `${scheme}://${domain}${cookie.path || '/'}`;
        await liveSession.cookies.remove(cookieUrl, cookie.name);
      }
    }
    return computeAuthStatus();
  });

  ipcMain.handle('livehub:get-webview-preload', () => {
    const rawPath = path.join(__dirname, 'webview-preload.js');
    const unpackedPath = rawPath.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
    const resolved = unpackedPath !== rawPath && existsSync(unpackedPath) ? unpackedPath : rawPath;
    return pathToFileURL(resolved).toString();
  });

  ipcMain.handle(
    'livehub:wake-webview',
    async (_event, webContentsId: number, width = 800, height = 500) => {
      try {
        const wc = webContents.fromId(webContentsId);
        if (!wc || wc.isDestroyed()) return;
        const cx = Math.max(40, Math.round(width * 0.5));
        const cy = Math.max(40, Math.round(height * 0.5));
        const bx = Math.max(60, Math.round(width * 0.72));
        const by = Math.max(40, Math.round(height - 36));
        wc.sendInputEvent({ type: 'mouseMove', x: cx, y: cy });
        await new Promise((r) => setTimeout(r, 80));
        wc.sendInputEvent({ type: 'mouseMove', x: bx, y: by });
      } catch {
        // Ignore if webContents was disposed
      }
    }
  );

  ipcMain.handle(
    'livehub:register-free-web',
    (_event, webContentsId: number) => {
      if (typeof webContentsId === 'number' && Number.isFinite(webContentsId)) {
        freeWebContentsIds.add(webContentsId);
        const wc = webContents.fromId(webContentsId);
        if (wc && !wc.isDestroyed()) {
          try {
            if (typeof wc.setZoomMode === 'function') {
              wc.setZoomMode('isolated');
            }
          } catch {
            // Ignore
          }
          setMobileWebContentsFlag(webContentsId, /iPhone|Mobile/i.test(wc.getUserAgent() || ''));
        }
      }
    }
  );

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

async function resolveShortLiveInput(
  rawInput: string,
  fallbackPlatform?: ChannelPlatform,
  restricted?: RestrictedHttpOptions
): Promise<ResolvedLiveInput> {
  const controller = new AbortController();
  const deadlineAt = Math.min(restricted?.deadlineAt ?? Infinity, Date.now() + (restricted?.timeoutMs ?? 7500));
  const restrictedOptions = { ...restricted, deadlineAt };
  const fetchRestricted: RestrictedFetcher = async (url, init, readOptions) =>
    (await requestRestrictedHttp(url, init, { ...restrictedOptions, ...readOptions })).response;
  const transport: StreamTransportOptions = restricted
    ? {
        transportPolicy: 'restricted',
        signal: AbortSignal.timeout(Math.max(0, deadlineAt - Date.now())),
        restrictedFetcher: restricted.lookupAllFn || restricted.allowLoopbackForTest || restricted.maxBodyBytes
          ? fetchRestricted : undefined,
      }
    : {};
  const initial = parseLiveInput(rawInput, fallbackPlatform);
  if (initial.ok && restricted) {
    if (!normalizeLiveTarget(initial.platform, initial.roomId)) {
      return { ok: false, needsPlatform: false, reason: '请选择有效的直播间' };
    }
    try {
      validateRestrictedLiveUrl(new URL(initial.url));
    } catch {
      return { ok: false, needsPlatform: false, reason: '直播链接域名不在允许范围内' };
    }
  }
  if (initial.ok) {
    // For Douyu vanity/short numeric room IDs (e.g. 728 -> 12821), keep user's friendly URL/roomId
    // or enrich suggestedName when available, while stream-extractor/danmaku resolve real rid automatically.
    if (initial.platform === 'douyu') {
      try {
        const resolved = await resolveDouyuRealRid(initial.roomId, transport);
        return {
          ...initial,
          roomId: resolved.rid || initial.roomId,
          url: buildCanonicalUrl('douyu', resolved.rid || initial.roomId),
          suggestedName: initial.suggestedName || resolved.room?.nickname,
          suggestedCategory:
            (resolved.room?.second_lvl_name || resolved.room?.cate_name || '').trim() || undefined,
        };
      } catch {
        return initial;
      }
    }
    if (initial.platform === 'xiaohongshu' && initial.roomId !== 'home') {
      try {
        const enriched = await enrichXiaohongshuRoomMeta(initial.roomId, initial.url, transport);
        return {
          ...initial,
          ...(enriched?.hostId ? { hostId: enriched.hostId } : {}),
          suggestedName: initial.suggestedName || enriched?.anchorName,
        };
      } catch {
        return initial;
      }
    }
    return initial;
  }
  if (!initial.needsShortResolve || !initial.shortUrl) {
    return {
      ok: false,
      needsPlatform: initial.needsPlatform,
      roomId: initial.roomId,
      suggestedName: initial.suggestedName,
      reason: initial.reason,
    };
  }

  const timeout = setTimeout(() => controller.abort(), Math.max(0, deadlineAt - Date.now()));
  try {
    // Follow redirects step-by-step so offline Douyin rooms don't silently lose room_id/web_rid by redirecting to live.douyin.com/
    const maxHops = 8;
    const visitedUrls: string[] = [initial.shortUrl];
    const seenUrls = new Set<string>([initial.shortUrl]);
    let currentUrl = initial.shortUrl;
    let lastResp: Response | null = null;
    let redirectLoopDetected = false;
    let redirectExhausted = false;
    let invalidRedirect = false;
    let appSchemeTarget: URL | null = null;

    const headers = {
      'User-Agent': MOBILE_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    };
    if (restricted) {
      const result = await requestRestrictedHttp(initial.shortUrl, { signal: controller.signal, headers }, restrictedOptions);
      lastResp = result.response;
      visitedUrls.splice(0, visitedUrls.length, ...result.visitedUrls);
      currentUrl = visitedUrls.at(-1) ?? initial.shortUrl;
      appSchemeTarget = result.appSchemeTarget;
      invalidRedirect = !appSchemeTarget && lastResp.status >= 300 && lastResp.status < 400;
    } else {
      for (let hop = 0; hop < maxHops; hop++) {
        const resp = await fetch(currentUrl, {
          redirect: 'manual',
          signal: controller.signal,
          headers,
        });
        lastResp = resp;
        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.headers.get('location');
          if (!loc) {
            invalidRedirect = true;
            break;
          }
          try {
            const nextParsed = new URL(loc, currentUrl);
            if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
              appSchemeTarget = nextParsed;
              break;
            }
            const nextUrl = nextParsed.toString();
            if (seenUrls.has(nextUrl)) {
              redirectLoopDetected = true;
              break;
            }
            if (hop === maxHops - 1) {
              redirectExhausted = true;
              break;
            }
            await resp.body?.cancel().catch(() => {});
            seenUrls.add(nextUrl);
            visitedUrls.push(nextUrl);
            currentUrl = nextUrl;
            continue;
          } catch {
            invalidRedirect = true;
            break;
          }
        }
        break;
      }
    }

    const finalUrl = currentUrl;

    // Xiaohongshu short links (xhslink.com): strictly classify by the verified final landing URL
    // so intermediate redirects or non-live note links (/explore/...) are never misclassified.
    let finalHost = '';
    try {
      finalHost = new URL(finalUrl).hostname.toLowerCase();
    } catch {
      finalHost = '';
    }
    const isXhsFlow =
      initial.platformHint === 'xiaohongshu' ||
      cookieDomainMatches(finalHost, 'xiaohongshu.com') ||
      cookieDomainMatches(finalHost, 'xhslink.com') ||
      appSchemeTarget?.protocol === 'xhsdiscover:';

    if (isXhsFlow) {
      await lastResp?.body?.cancel().catch(() => {});
      if (redirectLoopDetected || redirectExhausted) {
        return {
          ok: false,
          needsPlatform: false,
          reason: '小红书分享短链跳转异常（重定向过多或循环），请粘贴直播间网页链接',
        };
      }
      if (appSchemeTarget) {
        const dlRoomId = (
          appSchemeTarget.searchParams.get('room_id') ||
          appSchemeTarget.searchParams.get('roomId') ||
          ''
        ).trim();
        if (
          appSchemeTarget.protocol === 'xhsdiscover:' &&
          isValidXiaohongshuRoomId(dlRoomId)
        ) {
          const canonicalRoomUrl = buildCanonicalUrl('xiaohongshu', dlRoomId);
          const enriched = await enrichXiaohongshuRoomMeta(dlRoomId, canonicalRoomUrl, transport).catch(
            () => null
          );
          const dlNick = (appSchemeTarget.searchParams.get('host_nickname') || '').trim();
          return {
            ok: true,
            platform: 'xiaohongshu',
            roomId: dlRoomId,
            url: canonicalRoomUrl,
            ...(enriched?.hostId ? { hostId: enriched.hostId } : {}),
            suggestedName: initial.suggestedName || enriched?.anchorName || dlNick || undefined,
          };
        }
        return {
          ok: false,
          needsPlatform: false,
          reason: '该小红书短链跳转至客户端专属页面，请复制直播间网页链接后粘贴',
        };
      }
      if (
        invalidRedirect ||
        !finalHost ||
        cookieDomainMatches(finalHost, 'xhslink.com') ||
        !lastResp ||
        lastResp.status < 200 ||
        lastResp.status >= 300
      ) {
        return {
          ok: false,
          needsPlatform: false,
          reason: '该小红书分享短链已失效或无法访问，请重新复制最新直播链接',
        };
      }

      const finalParsed = parseLiveInput(finalUrl);
      if (finalParsed.ok && finalParsed.platform === 'xiaohongshu') {
        if (finalParsed.roomId !== 'home') {
          const enriched = await enrichXiaohongshuRoomMeta(
            finalParsed.roomId,
            finalParsed.url,
            transport
          ).catch(() => null);
          return {
            ...finalParsed,
            ...(enriched?.hostId ? { hostId: enriched.hostId } : {}),
            suggestedName:
              finalParsed.suggestedName || initial.suggestedName || enriched?.anchorName,
          };
        }
        return {
          ...finalParsed,
          suggestedName: finalParsed.suggestedName || initial.suggestedName,
        };
      }

      if (finalParsed.ok && finalParsed.platform === 'web') {
        return {
          ...finalParsed,
          suggestedName: initial.suggestedName || finalParsed.suggestedName,
        };
      }

      return {
        ok: false,
        needsPlatform: false,
        reason: '未能识别该小红书链接目标，请粘贴直播间链接或自由网页地址',
      };
    }

    // Check visited URLs (preferring specific live room URLs first; NEVER accept plaza 'home' as a short-link match!)
    for (let i = visitedUrls.length - 1; i >= 0; i--) {
      const candidate = parseLiveInput(visitedUrls[i], initial.platformHint);
      if (
        candidate.ok &&
        isLivePlatform(candidate.platform) &&
        candidate.roomId !== 'home'
      ) {
        if (candidate.platform === 'douyu') {
          const resolved = await resolveDouyuRealRid(candidate.roomId, transport).catch(() => null);
          const finalRid = resolved?.rid || candidate.roomId;
          return {
            ...candidate,
            roomId: finalRid,
            url: buildCanonicalUrl('douyu', finalRid),
            suggestedName: candidate.suggestedName || initial.suggestedName || resolved?.room?.nickname,
          };
        }
        return {
          ...candidate,
          suggestedName: candidate.suggestedName || initial.suggestedName,
        };
      }
    }

    const htmlText = lastResp ? await lastResp.text().catch(() => '') : '';

    // Douyu short links / topic pages
    if (
      initial.platformHint === 'douyu' ||
      visitedUrls.some((u) => /douyu\.com|douyucdn\.cn/i.test(u))
    ) {
      const ridFromUrl = visitedUrls
        .map((u) => u.match(/[?&](?:rid|roomId|room_id)=(\d+)/)?.[1])
        .find(Boolean);
      const ridFromHtml =
        htmlText.match(/"rid"\s*:\s*(\d+)/)?.[1] ||
        htmlText.match(/room_id["']?\s*[:=]\s*["']?(\d+)/)?.[1] ||
        htmlText.match(/\$ROOM\.room_id\s*=\s*(\d+)/)?.[1];
      const rawRid = ridFromUrl || ridFromHtml;
      if (rawRid) {
        const resolved = await resolveDouyuRealRid(rawRid, transport).catch(() => null);
        const finalRid = resolved?.rid || rawRid;
        return {
          ok: true,
          platform: 'douyu',
          roomId: finalRid,
          url: buildCanonicalUrl('douyu', finalRid),
          suggestedName: initial.suggestedName || resolved?.room?.nickname,
        };
      }
      return {
        ok: false,
        needsPlatform: false,
        reason: '未能从该斗鱼链接解析出房间号，请直接粘贴直播间链接或输入斗鱼房间号',
      };
    }

    // Douyin short links & reflow links (works even when the streamer is currently offline!)
    if (
      initial.platformHint === 'douyin' ||
      visitedUrls.some((u) => /douyin|iesdouyin|amemv/i.test(u))
    ) {
      let roomId: string | undefined;
      let webRid: string | undefined;
      for (const u of visitedUrls) {
        if (!webRid) {
          webRid =
            u.match(/[?&]web_rid=(\d+)/)?.[1] ||
            u.match(/live\.douyin\.com\/(\d+)/)?.[1];
        }
        if (!roomId) {
          roomId =
            u.match(/\/reflow\/(\d+)/)?.[1] ||
            u.match(/\/share\/live\/(\d+)/)?.[1] ||
            u.match(/[?&]room_id=(\d+)/)?.[1];
        }
      }

      let nickname: string | undefined;

      if (roomId) {
        try {
          const infoResp = await (restricted ? fetchRestricted : fetch)(
            `https://webcast.amemv.com/webcast/room/reflow/info/?type_id=0&live_id=1&room_id=${roomId}&app_id=1128`,
            {
              signal: controller.signal,
              headers: { 'User-Agent': MOBILE_UA },
            }
          );
          const infoJson = (await infoResp.json().catch(() => null)) as {
            data?: { room?: { owner?: { web_rid?: string; nickname?: string } } };
          } | null;
          webRid = infoJson?.data?.room?.owner?.web_rid || webRid;
          nickname = infoJson?.data?.room?.owner?.nickname || undefined;
        } catch {
          // Ignore reflow API lookup failures and fallback below
        }
      }

      if (!webRid && htmlText) {
        const htmlWebRid =
          htmlText.match(/"web_rid"\s*:\s*"(\d+)"/) ||
          htmlText.match(/web_rid=(\d+)/);
        webRid = htmlWebRid?.[1];
      }

      if (webRid) {
        return {
          ok: true,
          platform: 'douyin',
          roomId: webRid,
          url: buildCanonicalUrl('douyin', webRid),
          suggestedName: nickname || initial.suggestedName,
        };
      }

      // If this was a regular Douyin short video / profile share link (not a live room), open as free web!
      if (/^https?:\/\//i.test(finalUrl) && !/live\.douyin\.com\/?(\?|$)/i.test(finalUrl)) {
        return {
          ok: true,
          platform: 'web',
          roomId: buildWebRoomId(finalUrl),
          url: finalUrl,
          suggestedName: initial.suggestedName || suggestWebSiteName(finalUrl),
        };
      }

      return {
        ok: false,
        needsPlatform: false,
        reason: '该抖音分享链接已失效或主播已下播未返回房间号，请粘贴 live.douyin.com/房间号',
      };
    }

    // Non-live short link target (e.g. b23.tv -> bilibili.com/video/BV...): open seamlessly as free web
    const hasCompletedLanding =
      !invalidRedirect &&
      !appSchemeTarget &&
      !redirectLoopDetected &&
      !redirectExhausted &&
      (!lastResp || (lastResp.status >= 200 && lastResp.status < 300));
    if (hasCompletedLanding && /^https?:\/\//i.test(finalUrl)) {
      return {
        ok: true,
        platform: 'web',
        roomId: buildWebRoomId(finalUrl),
        url: finalUrl,
        suggestedName: initial.suggestedName || suggestWebSiteName(finalUrl),
      };
    }

    return {
      ok: false,
      needsPlatform: false,
      reason: `短链接未能解析出有效直播间（落地点：${finalUrl.slice(0, 48)}），请直接粘贴直播间地址或房间号`,
    };
  } catch {
    return {
      ok: false,
      needsPlatform: false,
      reason: '短链接解析超时或网络异常，可直接粘贴直播间链接或选择平台输入房间号',
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function resolveShortLiveInputRestricted(
  rawInput: string,
  fallbackPlatform?: ChannelPlatform,
  options: RestrictedHttpOptions = {}
): Promise<ResolvedLiveInput> {
  try {
    const result = await resolveShortLiveInput(rawInput, fallbackPlatform, options);
    return result.ok && normalizeLiveTarget(result.platform, result.roomId)
      ? result : projectRestrictedLiveInputFailure(result);
  } catch {
    return projectRestrictedLiveInputFailure({ ok: false });
  }
}

  ipcMain.handle(
    'livehub:resolve-live-input',
    async (
      _event, rawInput: string, fallbackPlatform?: ChannelPlatform,
      transportPolicy?: StreamTransportOptions['transportPolicy']
    ) => transportPolicy === 'restricted'
      ? resolveShortLiveInputRestricted(rawInput, fallbackPlatform)
      : resolveShortLiveInput(rawInput, fallbackPlatform)
  );

  ipcMain.handle('livehub:resolve-stream', async (_event, req: DirectStreamRequest) => {
    const playerObservation = req.playerBinding && liveStatuses.capturePlayerObservation({
      ...req.playerBinding, platform: req.platform, roomId: req.roomId,
    });
    const liveSession = session.fromPartition(LIVEHUB_PARTITION);
    const result = await resolveDirectStream(
      { ...req, enforcePublicStreamProbe: true },
      liveSession
    );
    if (result.ok) {
      registerStreamHost(result.flvUrl, result.referer);
      registerStreamHost(result.flvFallbackUrl, result.referer);
      registerStreamHost(result.hlsUrl, result.referer);
    }
    return playerObservation ? { ...result, playerObservation } : result;
  });

  ipcMain.handle('livehub:report-player-live-status', (_event, report: PlayerLiveStatusReport) => {
    if (report && typeof report === 'object') liveStatuses.reportPlayerStatus(report);
  });

  ipcMain.handle(
    'livehub:check-live-statuses',
    async (_event, items: LiveStatusCheckItem[]) => {
      return Array.isArray(items) ? liveStatuses.refresh(items.map(({ id }) => id)) : {};
    }
  );

  ipcMain.handle('livehub:cast-get-status', () => {
    if (!castServer) {
      throw new Error('Cast server not initialized');
    }
    return castServer.getStatus();
  });
  ipcMain.handle('livehub:cast-update-config', async (_event, patch: CastConfigPatch, desktopState?: PersistedState) => {
    if (!castServer) {
      throw new Error('Cast server not initialized');
    }
    if (!stateAuthority || statePersistence.isReadOnlyRecovery) return castServer.getStatus();
    if (!desktopState) return castServer.updateConfig(patch || {});

    // 先更新权威窗格，再切换运行中的投屏目标，避免从交换前的槽位解析直播。
    const accepted = acceptDesktopSnapshot(desktopState);
    if (!accepted) return castServer.getStatus();
    const { state } = accepted;
    await Promise.all([
      castServer.updateConfig({ ...patch, targetSlotIndex: state.settings.castTargetSlotIndex }),
      writeAuthoritativeStateToDisk(state),
    ]);
    return castServer.getStatus();
  });
  ipcMain.handle('livehub:cast-refresh-pad-qr', () => {
    if (!castServer) throw new Error('Cast server not initialized');
    return castServer.refreshPadPairingQr();
  });
  ipcMain.handle('livehub:cast-refresh-remote-qr', () => {
    if (!castServer) {
      throw new Error('Cast server not initialized');
    }
    return castServer.refreshRemotePairingQr();
  });
  ipcMain.handle(
    'livehub:cast-respond-pairing',
    (_event, requestId: string, approve: boolean) => {
      if (!castServer) {
        throw new Error('Cast server not initialized');
      }
      return castServer.respondPairing(String(requestId || ''), Boolean(approve));
    }
  );
  ipcMain.handle('livehub:cast-revoke-device', (_event, deviceId: string) => {
    if (!castServer) {
      throw new Error('Cast server not initialized');
    }
    return castServer.revokeDevice(String(deviceId || ''));
  });
  ipcMain.handle('livehub:cast-stop-all', async () => {
    if (!castServer) {
      throw new Error('Cast server not initialized');
    }
    return castServer.stopAllCasting();
  });

  const isValidDesktopSlot = (slot: unknown): slot is number =>
    typeof slot === 'number' && Number.isInteger(slot) && slot >= 0 && slot <= 3;

  ipcMain.handle(
    'livehub:start-danmaku',
    async (
      _event,
      slotIndex: number,
      platform: PlatformId,
      roomId: string,
      forceReconnect?: boolean
    ) => {
      if (!isValidDesktopSlot(slotIndex)) {
        return { ok: false, error: '无效的分屏槽位' };
      }
      return danmakuManager.startSlot(slotIndex, platform, roomId, Boolean(forceReconnect));
    }
  );

  ipcMain.handle('livehub:stop-danmaku', (_event, slotIndex: number) => {
    if (!isValidDesktopSlot(slotIndex)) return;
    danmakuManager.stopSlot(slotIndex);
  });

  ipcMain.handle('livehub:get-superchat-snapshot', (_event, slotIndex: number) => {
    if (!isValidDesktopSlot(slotIndex)) return null;
    return danmakuManager.getSlotSuperChatSnapshot(slotIndex);
  });

  ipcMain.handle(
    'livehub:send-danmaku',
    async (event, platform: PlatformId, roomId: string, text: string) => {
      if (
        isQuitting ||
        !mainWindow ||
        event.sender !== mainWindow.webContents ||
        event.senderFrame !== event.sender.mainFrame ||
        typeof roomId !== 'string' ||
        typeof text !== 'string'
      ) {
        return { ok: false, error: '无法发送这条弹幕' };
      }
      const navigationGeneration = mainFrameNavGeneration;
      return danmakuManager.sendDanmaku(platform, roomId, text, {
        isStillValid: () => !isQuitting && mainWindow?.webContents === event.sender &&
          navigationGeneration === mainFrameNavGeneration,
        signal: mainFrameSendValidity.signal,
      });
    }
  );

  ipcMain.handle('livehub:set-window-theme', (_event, isDark: boolean) => {
    currentWindowDarkTheme = Boolean(isDark);
    applyWindowChrome(
      miniWindowController?.isMiniChromeActive() ? 'mini' : 'normal',
      currentWindowDarkTheme
    );
  });


  // ---- Recording -----------------------------------------------------------
  ipcMain.handle('livehub:recorder-start', async (_event, input: StartRecordingInput) => {
    setRecordDir(cachedRecordDir);
    return startPaneRecording(input);
  });

  ipcMain.handle('livehub:recorder-stop', (_event, paneUid: string) => {
    return { accepted: stopPaneRecording(paneUid) };
  });

  ipcMain.handle(
    'livehub:recorder-await',
    async (_event, paneUid: string, timeoutMs?: number) => {
      const result = await awaitPaneRecording(paneUid, timeoutMs);
      forgetPaneRecording(paneUid);
      return result;
    }
  );

  ipcMain.handle('livehub:recorder-info', (_event, paneUid: string) => {
    return getPaneRecordingInfo(paneUid);
  });

  ipcMain.handle('livehub:recorder-open-dir', async () => {
    setRecordDir(cachedRecordDir);
    const dir = getRecordDir();
    try {
      await fs.mkdir(dir, { recursive: true });
      const err = await shell.openPath(dir);
      return err === '';
    } catch {
      return false;
    }
  });

  ipcMain.handle('livehub:set-sidebar-shortcut', async (_event, shortcut: string) => {
    const result = registerSidebarShortcut(shortcut);
    if (result.ok) {
      // Persist here rather than relying on the renderer's debounced save:
      // a restart before that flush would leave the accelerator unregistered
      // while the UI still showed it as configured.
      try {
        const current = stateAuthority?.getState() ?? lastSavedState;
        if (current) {
          const next = {
            ...current,
            settings: {
              ...current.settings,
              sidebarShortcut: shortcut.trim() || undefined,
            },
          };
          // StatePersistence writes stateAuthority.getState(), not this
          // argument, so the change must be applied to the authority first;
          // only updating lastSavedState would be shadowed and never hit disk.
          const accepted = acceptDesktopSnapshot(next);
          if (accepted) {
            await writeAuthoritativeStateToDisk(accepted.state);
          } else {
            lastSavedState = next;
            await writeAuthoritativeStateToDisk(next);
          }
        }
      } catch {
        // Registration succeeded; persistence failure must not disable the key.
      }
    }
    return result;
  });

  ipcMain.handle('livehub:recorder-choose-dir', async () => {
    const options = {
      title: '选择录制保存目录',
      properties: ['openDirectory', 'createDirectory'] as const,
      defaultPath: getRecordDir(),
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, { ...options, properties: [...options.properties] })
      : await dialog.showOpenDialog({ ...options, properties: [...options.properties] });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.handle('livehub:storage-usage', async () => {
    const [recordings, cache] = await Promise.all([getRecordDirUsage(), getCacheUsage()]);
    return { recordings, cache };
  });

  ipcMain.handle('livehub:open-cache-dir', async () => {
    const { dir } = await getCacheUsage();
    if (!existsSync(dir)) return false;
    const error = await shell.openPath(dir);
    return !error;
  });

  ipcMain.handle('livehub:recorder-usage', () => {
    setRecordDir(cachedRecordDir);
    return getRecordDirUsage();
  });

  ipcMain.handle('livehub:recorder-recover', () => {
    // Report what was recovered at startup, then clear so the notice shows once.
    const recovered = pendingRecordingRecovery;
    pendingRecordingRecovery = [];
    return recovered;
  });

  ipcMain.handle('livehub:copy-screenshot', async (_event, dataUrl: string) => {
    try {
      const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
      const buf = Buffer.from(base64, 'base64');
      if (buf.length === 0) return false;
      const blob = new Blob([buf], { type: 'image/png' });
      await clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('livehub:webview-copy-share-url', async (event, candidateHref?: unknown) => {
    try {
      const sender = event.sender;
      if (
        !sender ||
        sender.isDestroyed() ||
        sender.getType() !== 'webview' ||
        event.senderFrame !== sender.mainFrame
      ) {
        return { ok: false };
      }
      const senderUrl = sender.getURL();
      const parsedSender = parseLiveInput(senderUrl);
      if (
        !parsedSender.ok ||
        parsedSender.platform !== 'xiaohongshu' ||
        parsedSender.roomId === 'home'
      ) {
        return { ok: false };
      }
      const cleanUrl = sanitizeXiaohongshuLiveRoomUrl(
        typeof candidateHref === 'string' ? candidateHref : senderUrl,
        parsedSender.roomId
      );
      await clipboard.writeText(cleanUrl);
      return { ok: true, url: cleanUrl };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle('livehub:get-diagnostics', () => getDiagnostics());
  ipcMain.handle('livehub:clear-diagnostics', () => {
    clearDiagnostics();
  });

  ipcMain.handle('livehub:get-app-info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    userDataPath: app.getPath('userData'),
    rustCore: getRustCoreStatus(),
  }));

  let coreBenchInFlight = false;
  ipcMain.handle('livehub:run-core-benchmark', async (event, iterations?: number) => {
    if (
      !mainWindow ||
      event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame
    ) {
      throw new Error('拒绝非主窗口发起的压测调用');
    }
    if (coreBenchInFlight) {
      throw new Error('已有压测正在进行中，请稍候');
    }
    coreBenchInFlight = true;
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return runHybridDanmakuBenchmark(iterations);
    } finally {
      coreBenchInFlight = false;
    }
  });

  ipcMain.handle('livehub:check-updates', async () => {
    return checkForAppUpdates();
  });

  ipcMain.handle(
    'livehub:download-update',
    async (_event, url: string, fileName: string, options?: UpdateDownloadOptions) => {
      return downloadUpdateAsset(
        url,
        fileName,
        (progress) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('livehub:update-download-progress', progress);
          }
        },
        options
      );
    }
  );

  ipcMain.handle('livehub:cancel-update-download', async () => {
    await cancelActiveUpdateDownload();
  });

  ipcMain.handle('livehub:install-downloaded-update', async (_event, filePath: string) => {
    return installDownloadedUpdate(filePath, () => {
      void shutdownAndExit();
    });
  });

  ipcMain.handle('livehub:open-external-url', async (_event, url: string) => {
    return openSafeExternalUrl(url);
  });

  ipcMain.handle('livehub:open-release-page', openReleasePage);
  configureApplicationMenu();
  createMainWindow(initialState);
  createTray();
  screen.on('display-removed', handleDisplayMetricsChange);
  screen.on('display-metrics-changed', handleDisplayMetricsChange);
  recordDiagnostic(
    'info',
    'system',
    `YourOwn Live 已启动 (Electron ${process.versions.electron}, Chromium ${process.versions.chrome})`
  );

  app.on('activate', () => {
    if (isQuitting) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      showMainWindow();
    } else {
      createMainWindow(lastSavedState ?? initialState);
    }
  });
});

app.on('before-quit', (event) => {
  event.preventDefault();
  void shutdownAndExit();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  if (!isMac) {
    void shutdownAndExit();
  }
});
