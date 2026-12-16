import type {
  DouyuFollowGroupResult,
  DouyuFollowOverview,
  DouyuFollowRecentResult,
} from './douyu-follow';

export type PlatformId = 'huya' | 'douyu' | 'bilibili' | 'douyin' | 'xiaohongshu';

export type ChannelPlatform = PlatformId | 'web';

export type WebUserAgentMode = 'desktop' | 'mobile';

export type LayoutMode = '1x1' | '1x2' | '2x1' | '1+2' | '2x2' | 'stage';

export type PaneViewMode = 'pure' | 'full';

export type DanmakuArea = 'third' | 'half' | 'full';

export type DanmakuMode = 'scroll' | 'chat';

export type ThemeMode = 'light' | 'dark' | 'system';

export type VideoFitMode = 'contain' | 'cover';

export type ChannelSortMode = 'live' | 'watch' | 'custom';

export interface SplitRatios {
  col: number; // 20..80 percentage
  row: number; // 20..80 percentage
}

export interface WindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized?: boolean;
}

export interface MiniWindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

export type MiniWindowPhase = 'normal' | 'entering' | 'mini' | 'leaving';

export interface MiniWindowState {
  active: boolean;
  phase: MiniWindowPhase;
  slotIndex: number | null;
  alwaysOnTop: boolean;
  error?: string;
}

export interface DanmakuStatusEvent {
  slotIndex: number;
  state: 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'error';
  platform?: PlatformId;
  message?: string;
}

export interface DiagnosticLogEntry {
  id: string;
  ts: number;
  level: 'info' | 'warn' | 'error';
  source: 'stream' | 'danmaku' | 'window' | 'auth' | 'cast' | 'system';
  message: string;
}

export interface Channel {
  id: string;
  platform: ChannelPlatform;
  roomId: string;
  hostId?: string;
  name: string;
  group: string;
  url: string;
  pinned?: boolean;
  remarkLocked?: boolean;
  groupLocked?: boolean;
  createdAt: number;
}

export interface ChannelQuickOption {
  id: string;
  platform: ChannelPlatform;
  name: string;
  roomId?: string;
  hostId?: string;
}

export interface PaneSlot {
  slotIndex: number;
  /** 分屏的稳定身份。互换位置时随内容一起移动；不要用 slotIndex 代替它。 */
  uid: string;
  channelId: string | null;
  url: string | null;
  platform: ChannelPlatform | null;
  title: string;
  muted: boolean;
  mode: PaneViewMode;
  volume?: number;
  fitMode?: VideoFitMode;
  preferredQualityId?: string;
  preferredLineId?: string;
  danmakuEnabled?: boolean;
  webZoom?: number | 'auto';
  webUserAgentMode?: WebUserAgentMode;
}

export interface AppSettings {
  layout: LayoutMode;
  stageDockCount?: number;
  stageMainSlotIndex?: number;
  sidebarCollapsed: boolean;
  alwaysOnTop: boolean;
  globalMuted: boolean;
  soloSlotIndex: number | null;
  autoHighestQuality: boolean;
  hideGiftEffects: boolean;
  volumeNormalize?: boolean;
  danmakuEnabled: boolean;
  danmakuArea?: DanmakuArea;
  danmakuOpacity?: number;
  danmakuFontSize?: number;
  danmakuSpeed?: number;
  danmakuMode?: DanmakuMode;
  danmakuBlockKeywords?: string[];
  danmakuShowSuperChat?: boolean;
  roomPlaybackDelaySeconds?: Record<string, number>;
  theme?: ThemeMode;
  channelSortMode?: ChannelSortMode;
  customGroups?: string[];
  hiddenDefaultGroups?: string[];
  ignoredUpdateVersion?: string;
  splitRatios?: SplitRatios;
  windowBounds?: WindowBounds;
  miniWindowBounds?: MiniWindowBounds;
  bossKeyShortcut: string;
  /** Accelerator that toggles the channel sidebar; empty disables it. */
  sidebarShortcut?: string;
  castBindAddress?: string;
  castPort?: number;
  castTargetSlotIndex?: number;
  castLocalSuspend?: boolean;
  castDanmakuScale?: number;
  castBossNoticeAcked?: boolean;
  /** Directory for recorded streams; empty means the default Videos subfolder. */
  recordDir?: string;
  /** 'follow' records the pane's current quality; otherwise a quality id. */
  recordQualityMode?: string;
  /** Warn once the recordings folder exceeds this many gigabytes. */
  recordDiskWarnGb?: number;
  panes: PaneSlot[];
}

export interface PersistedState {
  channels: Channel[];
  settings: AppSettings;
  revision?: number;
  libraryRevision?: number;
}

export interface WebviewPurifyConfig {
  mode: PaneViewMode;
  autoHighestQuality: boolean;
  hideGiftEffects: boolean;
  danmakuEnabled: boolean;
}

export interface StreamOptionItem {
  id: string;
  label: string;
  active: boolean;
  locked?: boolean;
}

export interface StreamOptionsInfo {
  qualities: StreamOptionItem[];
  lines: StreamOptionItem[];
}

export interface CodecProbeResult {
  flvMse?: boolean;
  hlsJs?: boolean;
  nativeHls?: boolean;
  h264: boolean;
  hevc: boolean;
  av1: boolean;
  mseH264: boolean;
  mseHevc: boolean;
  mseAv1: boolean;
  workerMse: boolean;
  userAgent: string;
}

export interface ClientCodecCapabilities {
  hevcFlv?: boolean;
  av1Flv?: boolean;
}

export interface RustCoreStatus {
  active: boolean;
  name: string;
  version?: string;
  arch?: string;
  capabilities: string[];
  addonFile?: string;
}

export interface CoreBenchmarkComparison {
  rustActive: boolean;
  iterations: number;
  totalPackets: number;
  decodedMessages: number;
  rustMs: number | null;
  jsMs: number;
  speedup: number | null;
}

export interface PlatformAuthInfo {
  loggedIn: boolean;
  accountHint?: string;
  danmakuAuth?: { ready: boolean; revision: number };
}

export type AuthStatusMap = Record<PlatformId, PlatformAuthInfo>;

export interface ResolvedLiveInput {
  ok: boolean;
  platform?: ChannelPlatform;
  roomId?: string;
  hostId?: string;
  url?: string;
  suggestedName?: string;
  suggestedCategory?: string;
  needsPlatform?: boolean;
  reason?: string;
}

export interface DirectStreamRequest {
  platform: PlatformId;
  roomId: string;
  roomUrl?: string;
  playerBinding?: { channelId: string; expectedUrl: string };
  qualityId?: string;
  lineId?: string;
  autoHighestQuality?: boolean;
  supportsHevc?: boolean;
  supportedCodecs?: ClientCodecCapabilities;
  supportedContainers?: { flv: boolean; hls: boolean };
  /**
   * When true, any upstream CDN speed/fallback probes must pass hop-by-hop
   * public-unicast DNS validation and pinned IP connection before touching sockets.
   */
  enforcePublicStreamProbe?: boolean;
  allowLoopbackProbeForTest?: boolean;
}

export type DirectStreamCodec = 'avc' | 'hevc' | 'av1';

export interface DirectStreamResult {
  playerObservation?: PlayerLiveStatusObservation;
  ok: boolean;
  platform: PlatformId;
  roomId: string;
  canonicalRoomId?: string;
  hostId?: string;
  status: 'live' | 'offline' | 'error';
  title?: string;
  anchorName?: string;
  avatarUrl?: string;
  coverUrl?: string;
  category?: string;
  flvUrl?: string;
  flvCodec?: DirectStreamCodec;
  flvFallbackUrl?: string;
  flvFallbackQualityId?: string;
  hlsUrl?: string;
  hlsCodec?: DirectStreamCodec;
  referer: string;
  qualities: StreamOptionItem[];
  lines: StreamOptionItem[];
  error?: string;
}

export interface SuperChatBadgeMeta {
  id: string;
  price?: number;
  priceLabel: string;
  bgColor?: string;
  headerColor?: string;
}

export interface SuperChatItem {
  id: string;
  platform: PlatformId;
  roomKey: string;
  user: string;
  text: string;
  price?: number;
  priceLabel: string;
  durationSec?: number;
  receivedSeq?: number;
  ts: number;
  expiresAt?: number;
  bgColor?: string;
  headerColor?: string;
}

export interface SuperChatSnapshot {
  slotIndex: number;
  deliveryRoomKey?: string;
  platform: PlatformId;
  roomId: string;
  roomKey: string;
  leaseGeneration: number;
  revision: number;
  items: SuperChatItem[];
}

export interface SuperChatEvent {
  slotIndex: number;
  deliveryRoomKey?: string;
  platform: PlatformId;
  roomKey: string;
  leaseGeneration: number;
  revision: number;
  upserts?: SuperChatItem[];
  deletedIds?: string[];
  resyncRequired?: boolean;
}

export interface DanmakuMessage {
  id: string;
  slotIndex: number;
  deliveryRoomKey?: string;
  platform: PlatformId;
  user: string;
  text: string;
  color?: string;
  isSelf?: boolean;
  superChat?: SuperChatBadgeMeta;
  ts: number;
}

export interface SendDanmakuResult {
  ok: boolean;
  error?: string;
  needsLogin?: boolean;
  unsupportedPlatform?: boolean;
}

export type LiveStatusState = 'live' | 'replay' | 'offline' | 'unknown';

export type PadLayoutMode = 'single' | 'split-h' | 'split-v' | 'stage';

export type PadPlatformAuthSummary = Record<PlatformId, {
  loggedIn: boolean;
  danmakuReady: boolean;
  revision: number;
}>;

export interface PadChannelItem {
  id: string;
  platform: PlatformId;
  roomId: string;
  name: string;
  group: string;
  pinned: boolean;
  liveStatus: LiveStatusState;
  liveTitle?: string;
}

export type PadSlotPlayRef =
  | { kind: 'channel'; channelId: string }
  | { kind: 'room'; platform: PlatformId; roomId: string; roomRef?: string };

export interface ChannelMetaEnrichment {
  channelId: string;
  expectedPlatform: PlatformId;
  expectedRoomId: string;
  expectedUrl?: string;
  expectedTargetVersion?: number;
  anchorName?: string;
  category?: string;
  liveTitle?: string;
  hostId?: string;
  nextRoomId?: string;
  nextUrl?: string;
}

export type ChannelLibraryOperation = { opId?: string } & (
  | { type: 'add-channel'; channel: Channel; customGroupToEnsure?: string }
  | { type: 'rename-channel'; channelId: string; name: string; group?: string }
  | { type: 'set-pinned'; channelId: string; pinned: boolean }
  | { type: 'delete-channel'; channelId: string }
  | { type: 'move-channel'; channelId: string; targetChannelId: string; position: 'before' | 'after' }
  | ({ type: 'enrich-channel-meta' } & ChannelMetaEnrichment)
  | { type: 'enrich-channels-meta-batch'; entries: ChannelMetaEnrichment[] }
  | { type: 'import-channels'; channels: Channel[]; customGroups?: string[]; hiddenDefaultGroups?: string[] }
  | { type: 'create-group'; name: string }
  | { type: 'rename-group'; oldName: string; newName: string }
  | { type: 'delete-group'; name: string }
  | { type: 'restore-default-groups' }
);

export interface LibrarySyncSnapshot {
  libraryRevision: number;
  revision: number;
  channels: Channel[];
  customGroups: string[];
  hiddenDefaultGroups: string[];
  clearedChannelIds?: string[];
  renamedChannelId?: string;
}

export interface LibraryOperationResult {
  ok: boolean;
  snapshot: LibrarySyncSnapshot;
  channel?: Channel;
  persisted?: boolean;
  importCounts?: { added: number; skipped: number };
  error?: string;
}

export interface LiveStatusSyncPacket {
  statusSeq: number;
  statuses: Record<string, LiveRoomStatus>;
}

export interface LiveStatusCheckItem {
  id: string;
  platform: PlatformId;
  roomId: string;
  roomUrl?: string;
}

export interface PlayerLiveStatusObservation {
  targetVersion: number;
  requestSeq: number;
}

export interface PlayerLiveStatusReport {
  observation: PlayerLiveStatusObservation;
  channelId: string;
  platform: PlatformId;
  roomId: string;
  expectedUrl: string;
  status: 'live' | 'offline';
  title?: string;
  anchorName?: string;
  hostId?: string;
  category?: string;
}

export interface LiveRoomStatus {
  status: LiveStatusState;
  roomId?: string;
  hostId?: string;
  title?: string;
  anchorName?: string;
  category?: string;
  checkedAt: number;
}

export type UpdateDownloadChannel = 'direct' | 'mirror';

export interface UpdateAssetInfo {
  name: string;
  url: string;
  size: number;
  sha256?: string;
}

export interface UpdateDownloadOptions {
  channel?: UpdateDownloadChannel;
  expectedSha256?: string;
  checksumsUrl?: string;
  /**
   * Size the release metadata claims for this asset. Used to reject a mirror
   * that declares a different (e.g. enormous) length before it is written.
   */
  expectedSize?: number;
}

export interface AppUpdateCheckResult {
  ok: boolean;
  currentVersion: string;
  latestVersion?: string;
  hasUpdate: boolean;
  releaseName?: string;
  releaseNotes?: string;
  publishedAt?: string;
  releaseUrl: string;
  installerAsset?: UpdateAssetInfo;
  portableAsset?: UpdateAssetInfo;
  checksumsUrl?: string;
  isPortableInstall?: boolean;
  error?: string;
}

export interface UpdateDownloadProgress {
  phase: 'idle' | 'downloading' | 'verifying' | 'completed' | 'cancelled' | 'error';
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  fileName?: string;
  filePath?: string;
  channel?: UpdateDownloadChannel;
  sourceLabel?: string;
  verifiedSha256?: boolean;
  error?: string;
}

export type WatchStatsPeriod = 'today' | '7d' | '30d' | 'all';

export type WatchLeaderboardSort = 'duration' | 'unmuted' | 'recent' | 'sessions';

export interface StreamerWatchRecord {
  key: string;
  platform: PlatformId;
  roomId: string;
  hostId?: string;
  displayName: string;
  lastTitle?: string;
  category?: string;
  url: string;
  totalSeconds: number;
  unmutedSeconds: number;
  soloSeconds: number;
  sessionCount: number;
  longestSessionSeconds: number;
  firstWatchedAt: number;
  lastWatchedAt: number;
}

export interface DailyWatchBucket {
  date: string; // YYYY-MM-DD in local timezone
  wallClockSeconds: number;
  streamSeconds: number;
  unmutedSeconds: number;
  byStreamer: Record<string, number>;
  byStreamerUnmuted?: Record<string, number>;
  byPlatform: Partial<Record<PlatformId, number>>;
  hourlyWallSeconds?: number[];
  /**
   * Compact co-watch slice ledger keyed by `"<hour>|<streamerKey>@<1|0>,..."` -> seconds.
   * Enables exact reconstruction of wall-clock, audible, and hourly totals when deleting a streamer.
   */
  slices?: Record<string, number>;
}

export interface WatchStatsTotals {
  wallClockSeconds: number;
  streamSeconds: number;
  unmutedSeconds: number;
  hourlyWallSeconds: number[];
  archivedActiveDays?: number;
  archivedLongestStreakDays?: number;
  archivedTailDate?: string;
  archivedTailStreakDays?: number;
  archivedStreamerActiveDays?: Record<string, number>;
  archivedGroupOverlapSeconds?: Record<string, number>;
  archivedGroupOverlapUnmuted?: Record<string, number>;
  archivedGroupActiveDays?: Record<string, number>;
}

export interface WatchStatsLoadResult {
  store: WatchStatsStore;
  readError?: string;
}

export interface WatchStatsSaveOptions {
  forceReplace?: boolean;
}

export interface WatchStatsSaveResult {
  ok: boolean;
  error?: string;
  recoveredStore?: WatchStatsStore;
}

export interface WatchStatsStore {
  version: 1;
  updatedAt: number;
  totals: WatchStatsTotals;
  streamers: Record<string, StreamerWatchRecord>;
  daily: Record<string, DailyWatchBucket>;
}

export type TrayAction = 'toggle-mute' | 'toggle-mini-window' | 'open-settings' | 'open-watch-stats' | 'open-cast';

export interface ActiveWatchPanePayload {
  slotIndex: number;
  platform: PlatformId;
  roomId: string;
  hostId?: string;
  channelId?: string | null;
  displayName?: string;
  title?: string;
  category?: string;
  url?: string;
  unmuted: boolean;
  solo?: boolean;
}

/** Input for starting a recording on one pane. */
/**
 * Recording settings a pane needs to start a take.
 *
 * Passed as one object so a caller cannot supply one field and silently omit
 * the other; a missing field is a compile error.
 */
export interface PaneRecordSettings {
  /** 'follow' records the pane's current quality; otherwise a pinned tier id. */
  qualityMode: string;
  /** Free-space threshold in GB; 0 disables the check. */
  diskWarnGb: number;
}

export interface StartRecordingInput {
  /** Stable pane identity; never the slot index. */
  paneUid: string;
  platform: PlatformId;
  /** Human-readable streamer name, used in the file name. */
  title: string;
  url: string;
  fallbackUrl?: string;
  referer?: string;
  /** Free-space threshold in GB; 0 or undefined uses the configured default. */
  diskWarnGb?: number;
}

export type StartRecordingResult =
  | { ok: true; recordingId: string; filePath: string }
  | { ok: false; error: string };

/** Result reported once a recording has been finalized on disk. */
export interface RecordingStopResult {
  filePath: string;
  durationMs: number;
  bytes: number;
  interrupted: boolean;
  codec: string;
}

export interface RecordingInfo {
  paneUid: string;
  recordingId: string;
  startedAt: number;
  state: 'recording' | 'stopping' | 'stopped' | 'failed';
  durationMs: number;
  bytes: number;
  lastError?: string;
}

export interface PendingRecording {
  filePath: string;
  sizeBytes: number;
}

export interface RecordDirUsage {
  dir: string;
  totalBytes: number;
  fileCount: number;
}

export interface WatchStatsSyncSnapshot {
  store: WatchStatsStore;
  readError: string | null;
  historyRevision: number;
  lookup: Record<string, number>;
  activeStreamerKeys: string[];
  activeSessionSecondsByKey: Record<string, number>;
  activePanes: ActiveWatchPanePayload[];
}

export interface CastNetworkInterfaceInfo {
  id: string;
  name: string;
  address: string;
}

export type CastDeviceRole = 'tv' | 'remote' | 'pad';

export interface CastPairingRequest {
  requestId: string;
  role: CastDeviceRole;
  code: string;
  deviceHint: string;
  ip: string;
  requestedAt: number;
  expiresAt: number;
}

export interface CastPairedDevice {
  activeSlotCount?: number;
  deviceId: string;
  role: CastDeviceRole;
  deviceHint: string;
  ip: string;
  connected: boolean;
  pairedAt: number;
  lastSeenAt: number;
  playing?: boolean;
  protocol?: 'FLV' | 'HLS';
  resolution?: string;
  latencySec?: number | null;
}

export interface CastConfigPatch {
  enabled?: boolean;
  bindAddress?: string;
  port?: number;
  targetSlotIndex?: number;
  localSuspendOnPlaying?: boolean;
  tvDanmakuScale?: number;
}

export type CastStreamLoaderType = 'standard' | 'huya-annexb-hevc';

export interface CastStreamDescriptor {
  epoch: number;
  slotIndex: number;
  platform: PlatformId | null;
  roomId: string | null;
  hostId?: string;
  title?: string;
  anchorName?: string;
  avatarUrl?: string;
  coverUrl?: string;
  category?: string;
  status: 'idle' | 'resolving' | 'live' | 'offline' | 'error';
  error?: string;
  container?: 'flv' | 'hls';
  codec?: 'avc' | 'hevc' | 'av1';
  loaderType: CastStreamLoaderType;
  flvProxyUrl?: string;
  flvFallbackProxyUrl?: string;
  flvFallbackQualityId?: string;
  hlsProxyUrl?: string;
  qualities: StreamOptionItem[];
  lines: StreamOptionItem[];
  danmakuSupported: boolean;
}

export type PadSnapshot = Pick<CastStreamDescriptor,
  'slotIndex' | 'status' | 'error' | 'platform' | 'roomId' | 'title' | 'container' | 'codec' |
  'loaderType' | 'flvProxyUrl' | 'flvFallbackProxyUrl' | 'flvFallbackQualityId' | 'hlsProxyUrl' |
  'qualities' | 'lines' | 'danmakuSupported'
> & {
  mediaEpoch: number;
  playRef?: PadSlotPlayRef;
  channelId?: string;
  danmakuEnabled: boolean;
  playbackIntent: 'active' | 'suspended';
  danmakuLeaseGeneration?: number;
  danmakuDeliveryRoomKey?: string;
};

export type PadDanmakuEventFrame = {
  slotIndex: number;
  leaseGeneration: number;
  deliveryRoomKey: string;
} & (
  | { type: 'PAD_DANMAKU_BATCH'; platform: PlatformId; roomId: string; batch: DanmakuMessage[] }
  | { type: 'PAD_DANMAKU_STATUS'; status: DanmakuStatusEvent }
  | { type: 'PAD_SUPERCHAT_EVENT'; event: SuperChatEvent }
);

export interface CastTvSettingsSnapshot {
  muted: boolean;
  volume: number;
  fitMode: VideoFitMode;
  danmakuEnabled: boolean;
  danmakuArea: DanmakuArea;
  danmakuOpacity: number;
  danmakuFontSize: number;
  danmakuScale: number;
  danmakuSpeed: number;
  danmakuMode: DanmakuMode;
  danmakuBlockKeywords: string[];
}

export interface CastRemoteControlCommand {
  type:
    | 'select-channel'
    | 'select-slot'
    | 'select-quality'
    | 'select-line'
    | 'reload-stream'
    | 'toggle-mute'
    | 'set-volume'
    | 'toggle-danmaku'
    | 'update-danmaku-prefs';
  channelId?: string;
  slotIndex?: number;
  qualityId?: string;
  lineId?: string;
  volume?: number;
  danmakuArea?: DanmakuArea;
  danmakuOpacity?: number;
  danmakuFontSize?: number;
  danmakuScale?: number;
  danmakuSpeed?: number;
  danmakuMode?: DanmakuMode;
}

export interface CastServerStatus {
  enabled: boolean;
  listening: boolean;
  bindAddress: string;
  port: number;
  actualPort: number | null;
  tvUrl: string | null;
  remotePairingUrl: string | null;
  remoteBootstrapExpiresAt: number | null;
  padUrl: string | null;
  padPairingUrl: string | null;
  padBootstrapExpiresAt: number | null;
  interfaces: CastNetworkInterfaceInfo[];
  targetSlotIndex: number;
  localSuspendOnPlaying: boolean;
  localSuspendActive: boolean;
  tvDanmakuScale: number;
  activeTvDevice: CastPairedDevice | null;
  pairedDevices: CastPairedDevice[];
  pendingPairings: CastPairingRequest[];
  currentStream: CastStreamDescriptor | null;
  error?: string;
}

export interface LiveHubAPI {
  platform: NodeJS.Platform;
  startPaneRecording: (input: StartRecordingInput) => Promise<StartRecordingResult>;
  /** Signals a stop; returns immediately. Follow with `awaitPaneRecording`. */
  stopPaneRecording: (paneUid: string) => Promise<{ accepted: boolean }>;
  awaitPaneRecording: (
    paneUid: string,
    timeoutMs?: number
  ) => Promise<RecordingStopResult | null>;
  getRecordingInfo: (paneUid: string) => Promise<RecordingInfo | null>;
  openRecordingDir: () => Promise<boolean>;
  /** Recordings and cache sizes, for the settings panel. */
  getStorageUsage: () => Promise<{
    recordings: { dir: string; totalBytes: number; fileCount: number };
    cache: { dir: string; totalBytes: number };
  }>;
  openCacheDir: () => Promise<boolean>;
  /** Opens a folder picker; resolves to null when the user cancels. */
  chooseRecordingDir: () => Promise<string | null>;
  setSidebarShortcut: (shortcut: string) => Promise<{ ok: boolean; error?: string }>;
  onToggleSidebarShortcut: (listener: () => void) => () => void;
  recoverPendingRecordings: () => Promise<PendingRecording[]>;
  getRecordDirUsage: () => Promise<RecordDirUsage>;
  loadState: () => Promise<PersistedState | null>;
  onStateReadOnlyRecovery: (callback: (readOnly: boolean) => void) => () => void;
  saveState: (state: PersistedState) => Promise<number | void>;
  onStatePersistenceStatus: (callback: (failed: boolean) => void) => () => void;
  applyLibraryOperation: (op: ChannelLibraryOperation) => Promise<LibraryOperationResult>;
  onLibrarySync: (callback: (snapshot: LibrarySyncSnapshot) => void) => () => void;
  onLiveStatusesSync: (callback: (packet: LiveStatusSyncPacket) => void) => () => void;
  refreshPadPairingQr: () => Promise<CastServerStatus>;
  loadWatchStats: () => Promise<WatchStatsLoadResult>;
  saveWatchStats: (
    stats: WatchStatsStore,
    options?: WatchStatsSaveOptions
  ) => Promise<WatchStatsSaveResult>;
  getWatchStatsSnapshot: () => Promise<WatchStatsSyncSnapshot>;
  reportDesktopWatchSlot: (
    slotIndex: number,
    pane: ActiveWatchPanePayload | null
  ) => Promise<void>;
  clearDesktopWatchSlotsFrom: (visibleSlotCount: number) => Promise<void>;
  removeWatchStreamer: (
    streamerKey: string,
    memberKeys?: string[]
  ) => Promise<WatchStatsSyncSnapshot>;
  clearAllWatchStats: () => Promise<WatchStatsSyncSnapshot>;
  importWatchStatsStore: (store: WatchStatsStore) => Promise<WatchStatsSyncSnapshot>;
  flushWatchStats: () => Promise<boolean>;
  ackBeforeClose: () => Promise<void>;
  setAlwaysOnTop: (flag: boolean) => Promise<boolean>;
  setPlayerWindowFullScreen: (flag: boolean) => Promise<void>;
  setMiniMode: (enabled: boolean, slotIndex?: number) => Promise<MiniWindowState>;
  getMiniModeState: () => Promise<MiniWindowState>;
  setMiniAlwaysOnTop: (flag: boolean) => Promise<MiniWindowState>;
  getWindowVisibility: () => Promise<{ hidden: boolean; bossHidden: boolean }>;
  toggleBossHide: () => Promise<boolean>;
  setBossKeyShortcut: (shortcut: string) => Promise<{ ok: boolean; error?: string }>;
  openPlatformLogin: (platform: PlatformId) => Promise<void>;
  getAuthStatus: () => Promise<AuthStatusMap>;
  getDouyuFollowOverview: (force?: boolean) => Promise<DouyuFollowOverview>;
  getDouyuFollowGroup: (gid: string, page?: number, force?: boolean) => Promise<DouyuFollowGroupResult>;
  getDouyuFollowRecent: (page?: number, force?: boolean) => Promise<DouyuFollowRecentResult>;
  clearPlatformCookies: (platform?: PlatformId) => Promise<AuthStatusMap>;
  getWebviewPreloadPath: () => Promise<string>;
  wakeWebview: (webContentsId: number, width?: number, height?: number) => Promise<void>;
  registerFreeWebContents: (webContentsId: number) => Promise<void>;
  resolveLiveInput: (rawInput: string, fallbackPlatform?: ChannelPlatform) => Promise<ResolvedLiveInput>;
  resolveStream: (req: DirectStreamRequest) => Promise<DirectStreamResult>;
  reportPlayerLiveStatus: (report: PlayerLiveStatusReport) => Promise<void>;
  checkLiveStatuses: (
    items: LiveStatusCheckItem[]
  ) => Promise<Record<string, LiveRoomStatus>>;
  startDanmaku: (
    slotIndex: number,
    platform: PlatformId,
    roomId: string,
    forceReconnect?: boolean
  ) => Promise<{ ok: boolean; error?: string }>;
  stopDanmaku: (slotIndex: number) => Promise<void>;
  getSuperChatSnapshot: (slotIndex: number) => Promise<SuperChatSnapshot | null>;
  sendDanmaku: (
    platform: PlatformId,
    roomId: string,
    text: string
  ) => Promise<SendDanmakuResult>;
  setWindowTheme: (isDark: boolean) => Promise<void>;
  copyScreenshot: (dataUrl: string) => Promise<boolean>;
  getDiagnostics: () => Promise<DiagnosticLogEntry[]>;
  clearDiagnostics: () => Promise<void>;
  getAppInfo: () => Promise<{
    version: string;
    electron: string;
    chrome: string;
    userDataPath: string;
    rustCore: RustCoreStatus;
  }>;
  runCoreBenchmark: (iterations?: number) => Promise<CoreBenchmarkComparison>;
  checkForUpdates: () => Promise<AppUpdateCheckResult>;
  downloadUpdate: (
    url: string,
    fileName: string,
    options?: UpdateDownloadOptions
  ) => Promise<{
    ok: boolean;
    filePath?: string;
    cancelled?: boolean;
    verifiedSha256?: boolean;
    error?: string;
  }>;
  cancelUpdateDownload: () => Promise<void>;
  installDownloadedUpdate: (filePath: string) => Promise<{ ok: boolean; error?: string }>;
  openExternalUrl: (url: string) => Promise<boolean>;
  openReleasePage: () => Promise<boolean>;
  getCastStatus: () => Promise<CastServerStatus>;
  updateCastConfig: (patch: CastConfigPatch, desktopState?: PersistedState) => Promise<CastServerStatus>;
  refreshRemotePairingQr: () => Promise<CastServerStatus>;
  respondCastPairing: (requestId: string, approve: boolean) => Promise<CastServerStatus>;
  revokeCastDevice: (deviceId: string) => Promise<CastServerStatus>;
  stopAllCasting: () => Promise<CastServerStatus>;
  onBossKeyTriggered: (callback: (hidden: boolean) => void) => () => void;
  onWindowVisibilityChanged: (
    callback: (payload: { hidden: boolean; bossHidden: boolean }) => void
  ) => () => void;
  onAuthStatusChanged: (
    callback: (payload: { status: AuthStatusMap; changedPlatform?: PlatformId }) => void
  ) => () => void;
  onDanmakuBatch: (callback: (batch: DanmakuMessage[]) => void) => () => void;
  onSuperChatEvent: (callback: (ev: SuperChatEvent) => void) => () => void;
  onDanmakuStatus: (callback: (ev: DanmakuStatusEvent) => void) => () => void;
  onDiagnosticLog: (callback: (entry: DiagnosticLogEntry) => void) => () => void;
  onTrayAction: (callback: (action: TrayAction) => void) => () => void;
  onBeforeWindowClose: (callback: () => void) => () => void;
  onWindowFullScreenChanged: (callback: (isFullScreen: boolean) => void) => () => void;
  onMiniModeChanged: (callback: (state: MiniWindowState) => void) => () => void;
  onUpdateDownloadProgress: (callback: (progress: UpdateDownloadProgress) => void) => () => void;
  onWatchStatsUpdated: (callback: (snapshot: WatchStatsSyncSnapshot) => void) => () => void;
  onCastStatusChanged: (callback: (status: CastServerStatus) => void) => () => void;
  onCastRemoteCommand: (
    callback: (cmd: CastRemoteControlCommand, authoritativeState?: PersistedState) => void
  ) => () => void;
}
