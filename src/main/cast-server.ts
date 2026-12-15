import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';
import { applyCastRemoteCommand } from '../shared/cast-command';
import {
  buildCanonicalUrl,
  isLivePlatform,
  isSafeChannelId,
  isValidLiveRoomId,
  sanitizeXiaohongshuLiveRoomUrl,
  parseLiveInput,
  PLATFORMS,
  supportsDirectDanmaku,
} from '../shared/platforms';
import type {
  CastConfigPatch,
  CastDeviceRole,
  CastNetworkInterfaceInfo,
  CastPairedDevice,
  CastPairingRequest,
  CastRemoteControlCommand,
  CastServerStatus,
  CastStreamDescriptor,
  CastTvSettingsSnapshot,
  ChannelLibraryOperation,
  ChannelPlatform,
  CodecProbeResult,
  DanmakuMessage,
  DanmakuStatusEvent,
  DirectStreamRequest,
  DirectStreamResult,
  LibraryOperationResult,
  LibrarySyncSnapshot,
  LiveRoomStatus,
  PlatformId,
  ResolvedLiveInput,
  PersistedState,
} from '../shared/types';
import type { WatchStatsTracker } from '../shared/watch-stats-tracker';
import { CastStreamProxy, type CastStreamProxyOptions } from './cast-stream-proxy';
import type { DanmakuManager } from './danmaku-manager';
import { MAX_PAIRED_PADS, PadSessionController, padDanmakuLeaseId, safePadText, type PadSessionOptions } from './pad-session';
import { projectPadChannelItem } from './pad-projection';
import { normalizeLiveTarget } from './restricted-http';
import { recordDiagnostic } from './diagnostics';

const DEFAULT_CAST_PORT = 19527;
const MAX_PORT_PROBES = 16;
const PAIRING_REQUEST_TTL_MS = 3 * 60 * 1000;
const REMOTE_BOOTSTRAP_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_PAIRINGS = 12;
const MAX_JSON_BODY_BYTES = 32 * 1024;
const TV_WATCH_LEASE_TTL_MS = 7_500;
const RECONNECT_MIN_INTERVAL_MS = 1_100;

const VIRTUAL_NIC_RE =
  /(wsl|hyper-v|vethernet|docker|vmware|virtualbox|vbox|tailscale|zerotier|clash|mihomo|sing-box|wireguard|tun|tap|utun|loopback|npcap)/i;

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const CAST_ENTRIES = ['/tv.html', '/remote.html', '/pad.html'];
const DEV_PROXY_EXACT = new Set([...CAST_ENTRIES, '/icon.png', '/@react-refresh']);
const DEV_PROXY_ALLOW_PREFIXES = [
  '/src/pad/',
  '/src/shared/stage-layout',
  '/src/shared/room-playback-delay',
  '/src/shared/playback-danmaku-queue',
  '/src/shared/watch-stats',
  '/src/tv/',
  '/src/remote/',
  '/src/renderer/codec-probe',
  '/src/renderer/components/DirectPlayer',
  '/src/renderer/components/DanmakuOverlay',
  '/src/renderer/components/DanmakuSettingsPopover',
  '/src/renderer/components/SuperChatPanel',
  '/src/renderer/player/',
  '/src/renderer/styles/',
  '/src/renderer/assets/',
  '/src/shared/danmaku-layout',
  '/src/shared/mini-window',
  '/src/shared/platforms',
  '/src/shared/superchat',
  '/src/shared/superchat-position',
  '/src/shared/types',
  '/node_modules/',
  '/@vite/',
  '/@id/',
];

const ROLE_COOKIE: Record<CastDeviceRole, string> = {
  tv: 'yl_cast_tv', remote: 'yl_cast_remote', pad: 'yl_cast_pad',
};
const PAD_CAPACITY_ERROR = '已达平板并发上限（4 台），请先在电脑端断开一台设备';

export function parseCastRole(raw: unknown): CastDeviceRole | null {
  return raw === 'tv' || raw === 'remote' || raw === 'pad' ? raw : null;
}

const WS_TICKET_TTL_MS = 30_000;
const MAX_PENDING_PAD_HANDSHAKES = 4;
const MAX_PAD_WS_CLIENTS = 8;

type RemoteCommandOutcome = { ok: boolean; error?: string };

interface PairedDeviceInternal extends CastPairedDevice {
  pendingPadHandshakes: number;
  newlyPairedUntil: number;
  sessionTokenHash: string;
  codecs: CodecProbeResult | null;
  hevcDisabledForRoomKey: string | null;
  preferHlsForRoomKey: string | null;
  lastMediaTime: number | null;
  lastHeartbeatAt: number;
  playingExpiryTimer: NodeJS.Timeout | null;
  processedCmdIds: Map<string, RemoteCommandOutcome>;
  wsClients: Set<WebSocket>;
}

interface PendingPairingInternal extends CastPairingRequest {
  claimSecretHash: string;
  approved: boolean;
  approvedSessionToken: string | null;
  rejected: boolean;
}

export interface CastServerDeps {
  distDir: string;
  getDevServerUrl?: () => string | undefined;
  getPersistedState: () => PersistedState;
  mutatePersistedState?: (mutator: (prev: PersistedState) => PersistedState) => void;
  getLiveStatuses?: () => Record<string, LiveRoomStatus>;
  resolveStream: (req: DirectStreamRequest & { transportPolicy?: 'restricted' }) => Promise<DirectStreamResult>;
  resolveLiveInputRestricted?: (input: string, fallbackPlatform?: PlatformId) => Promise<ResolvedLiveInput>;
  applyLibraryOperation?: (op: ChannelLibraryOperation) => Promise<LibraryOperationResult>;
  replayLibraryOperation?: (opId: string) => Promise<LibraryOperationResult | undefined>;
  refreshLiveStatuses?: (channelIds?: string[]) => Promise<unknown>;
  getAuthSummary?: PadSessionOptions['getAuthSummary'];
  padFirstConnectGraceMs?: number;
  padSessionOptions?: Pick<PadSessionOptions,
    'pingIntervalMs' | 'disconnectGraceMs' | 'acquireDanmaku' | 'releaseDanmaku' | 'sendMinIntervalMs'
  >;
  danmakuManager: DanmakuManager;
  watchStatsTracker: WatchStatsTracker;
  onStatusChanged?: (status: CastServerStatus) => void;
  onRemoteCommand?: (cmd: CastRemoteControlCommand) => RemoteCommandOutcome | void;
  allowLoopbackBindForTest?: boolean;
  playingLeaseTtlMs?: number;
  proxyOptions?: CastStreamProxyOptions;
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k && v) {
      out[k] = v;
    }
  }
  return out;
}

function summarizeUserAgent(uaRaw: string | undefined, fallbackRole: CastDeviceRole): string {
  const ua = (uaRaw || '').trim();
  if (!ua && fallbackRole === 'pad') return '平板浏览器';
  if (!ua) return fallbackRole === 'tv' ? '智能大屏浏览器' : '手机遥控端';
  if (/Android.*TV|BRAVIA|MiTV|AFT|Changhong|Hisense|TCL|Konka|Skyworth|Dangbei|Xgimi/i.test(ua)) {
    return 'Android TV 大屏';
  }
  if (/Tizen|Smart-TV|Web0S|WebOS/i.test(ua)) return '智能电视浏览器';
  if (/iPad/i.test(ua)) return 'iPad 平板';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? 'Android 手机' : 'Android 平板/电视';
  if (/Macintosh/i.test(ua)) return 'Mac 浏览器';
  if (/Windows/i.test(ua)) return 'Windows 浏览器';
  if (fallbackRole === 'pad') return '平板浏览器';
  return fallbackRole === 'tv' ? '大屏接收端' : '移动遥控端';
}

function normalizeRemoteIp(rawIp: string | undefined): string {
  const ip = (rawIp || '').trim();
  if (ip.startsWith('::ffff:')) return ip.slice(7);
  return ip || 'unknown';
}

export function enumerateLanInterfaces(includeLoopback = false): CastNetworkInterfaceInfo[] {
  const nets = os.networkInterfaces();
  const candidates: Array<CastNetworkInterfaceInfo & { score: number }> = [];

  for (const [name, list] of Object.entries(nets)) {
    if (!list) continue;
    for (const info of list) {
      const isIPv4 = info.family === 'IPv4' || (info as unknown as { family?: number }).family === 4;
      if (!isIPv4) continue;
      if (info.internal) {
        if (includeLoopback && info.address === '127.0.0.1') {
          candidates.push({
            id: `${name}:127.0.0.1`,
            name: `${name} (Loopback)`,
            address: '127.0.0.1',
            score: 99,
          });
        }
        continue;
      }
      if (info.address.startsWith('169.254.')) continue;

      const isVirtual = VIRTUAL_NIC_RE.test(name);
      let score = isVirtual ? 50 : 0;
      if (info.address.startsWith('192.168.')) score += 1;
      else if (info.address.startsWith('10.')) score += 2;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(info.address)) score += 3;
      else score += 10;

      candidates.push({
        id: `${name}:${info.address}`,
        name,
        address: info.address,
        score,
      });
    }
  }

  candidates.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  return candidates.map(({ id, name, address }) => ({ id, name, address }));
}

export class CastServer {
  private readonly deps: CastServerDeps;
  private readonly streamProxy: CastStreamProxy;
  private readonly padSessions: PadSessionController;
  private serverGen = 0;
  private pendingPadInputs = 0;
  private padAuthTimer?: NodeJS.Timeout;
  private padBootstrap: { tokenHash: string; rawToken: string; expiresAt: number } | null = null;

  private enabled = false;
  private bindAddress = '';
  private preferredPort = DEFAULT_CAST_PORT;
  private actualPort: number | null = null;
  private targetSlotIndex = 0;
  private localSuspendOnPlaying = true;
  private tvDanmakuScale = 1.45;
  private lastError: string | undefined;

  private httpServer: http.Server | null = null;
  private wsServer: WebSocketServer | null = null;
  private openSockets = new Set<import('node:net').Socket>();

  private pairedDevices = new Map<string, PairedDeviceInternal>();
  private tokenHashToDeviceId = new Map<string, string>();
  private pendingPairings = new Map<string, PendingPairingInternal>();
  private remoteBootstrap: { tokenHash: string; rawToken: string; expiresAt: number } | null = null;
  private ephemeralWsTickets = new Map<
    string,
    { deviceId: string; role: CastDeviceRole; expiresAt: number; serverGen: number }
  >();
  private cachedDistAssetAllowlist: { sig: string; paths: Set<string> } | null = null;

  // Playback & failover state for the active TV single-pane stage
  private epoch = 0;
  private currentStream: CastStreamDescriptor | null = null;
  private lastResolvedRoomSig = '';
  private resolveInFlightToken = 0;
  private lastReconnectAt = 0;
  private recentFailTimestamps: number[] = [];
  private triedLineIds = new Set<string>();
  private forcedLineId: string | undefined;
  private liveStatusSeq = 0;
  private liveStatuses: Record<string, LiveRoomStatus> = {};

  constructor(deps: CastServerDeps) {
    this.deps = deps;
    this.streamProxy = new CastStreamProxy(deps.proxyOptions);
    this.padSessions = new PadSessionController({
      acquireDanmaku: (deviceId, slotIndex, platform, roomId, publishBinding) => {
        void deps.danmakuManager.acquireLease({
          leaseId: padDanmakuLeaseId(deviceId, slotIndex),
          kind: 'cast', receiverId: deviceId, slotIndex, includeSelfMark: true, structuredSuperChat: true,
        }, platform, roomId, false, publishBinding);
      },
      releaseDanmaku: (deviceId, slotIndex) => deps.danmakuManager.releaseLease?.(padDanmakuLeaseId(deviceId, slotIndex)),
      getDanmakuSnapshot: leaseId => deps.danmakuManager.getLeaseSuperChatSnapshot(leaseId),
      sendDanmaku: (platform, roomId, text, options) => deps.danmakuManager.sendDanmaku(platform, roomId, text, options),
      ...deps.padSessionOptions,
      streamProxy: this.streamProxy,
      resolveStream: deps.resolveStream,
      getPersistedState: deps.getPersistedState,
      getLiveStatuses: () => deps.getLiveStatuses?.() ?? this.liveStatuses,
      getAuthSummary: deps.getAuthSummary,
      onStatusChanged: (id, connected) => {
        const dev = this.pairedDevices.get(id);
        if (!dev) return;
        dev.connected = connected;
        dev.lastSeenAt = Date.now();
        this.emitStatusChanged();
      },
    });

    const saved = deps.getPersistedState().settings;
    if (saved.castBindAddress) this.bindAddress = saved.castBindAddress;
    if (typeof saved.castPort === 'number' && saved.castPort >= 1024 && saved.castPort <= 65535) {
      this.preferredPort = Math.floor(saved.castPort);
    }
    if (typeof saved.castTargetSlotIndex === 'number' && saved.castTargetSlotIndex >= 0 && saved.castTargetSlotIndex <= 3) {
      this.targetSlotIndex = saved.castTargetSlotIndex;
    }
    if (typeof saved.castLocalSuspend === 'boolean') {
      this.localSuspendOnPlaying = saved.castLocalSuspend;
    }
    if (typeof saved.castDanmakuScale === 'number' && saved.castDanmakuScale >= 0.8 && saved.castDanmakuScale <= 2.4) {
      this.tvDanmakuScale = saved.castDanmakuScale;
    }

    this.deps.danmakuManager.setCastCallbacks({
      emitCastBatch: (receiverId, roomKey, batch) =>
        this.handleCastDanmakuBatch(receiverId, roomKey, batch),
      emitCastStatus: (receiverId, ev) => this.handleCastDanmakuStatus(receiverId, ev),
      emitCastLeaseBatch: (...args) => this.padSessions.handleDanmakuBatch(...args),
      emitCastLeaseStatus: (...args) => this.padSessions.handleDanmakuStatus(...args),
      emitCastSuperChat: (...args) => this.padSessions.handleSuperChatEvent(...args),
    });
  }

  private getActiveOrigin(): string | null {
    if (!this.httpServer || !this.actualPort || !this.bindAddress) return null;
    return `http://${this.bindAddress}:${this.actualPort}`;
  }

  private getActiveTvInternal(): PairedDeviceInternal | null {
    for (const dev of this.pairedDevices.values()) {
      if (dev.role === 'tv') return dev;
    }
    return null;
  }

  private isLocalSuspendActive(): boolean {
    if (!this.enabled || !this.httpServer || !this.localSuspendOnPlaying) return false;
    const tv = this.getActiveTvInternal();
    return Boolean(tv && tv.connected && tv.playing && this.currentStream?.status === 'live');
  }

  public getStatus(): CastServerStatus {
    this.pruneExpiredPairings();
    const interfaces = enumerateLanInterfaces(Boolean(this.deps.allowLoopbackBindForTest));
    const effectiveBind =
      this.bindAddress && interfaces.some((i) => i.address === this.bindAddress)
        ? this.bindAddress
        : interfaces[0]?.address || '';

    const origin = this.getActiveOrigin();
    const tvUrl = origin ? `${origin}/tv` : null;

    let remotePairingUrl: string | null = null;
    let remoteBootstrapExpiresAt: number | null = null;
    if (origin) {
      this.ensureRemoteBootstrapToken();
      this.ensurePadBootstrapToken();
      if (this.remoteBootstrap) {
        remotePairingUrl = `${origin}/remote#pair=${this.remoteBootstrap.rawToken}`;
        remoteBootstrapExpiresAt = this.remoteBootstrap.expiresAt;
      }
    }

    const toPublicDevice = (d: PairedDeviceInternal): CastPairedDevice => ({
      deviceId: d.deviceId,
      ...(d.role === 'pad' ? { activeSlotCount: this.padSessions.activeSlotCount(d.deviceId) } : {}),
      role: d.role,
      deviceHint: d.deviceHint,
      ip: d.ip,
      connected: d.connected,
      pairedAt: d.pairedAt,
      lastSeenAt: d.lastSeenAt,
      playing: d.playing,
      protocol: d.protocol,
      resolution: d.resolution,
      latencySec: d.latencySec,
    });

    const activeTv = this.getActiveTvInternal();

    return {
      enabled: this.enabled,
      listening: Boolean(this.httpServer && this.actualPort),
      bindAddress: this.httpServer ? this.bindAddress : effectiveBind,
      port: this.preferredPort,
      actualPort: this.actualPort,
      tvUrl,
      remotePairingUrl,
      remoteBootstrapExpiresAt,
      padUrl: origin ? `${origin}/pad` : null,
      padPairingUrl: origin && this.padBootstrap ? `${origin}/pad#pair=${this.padBootstrap.rawToken}` : null,
      padBootstrapExpiresAt: origin && this.padBootstrap ? this.padBootstrap.expiresAt : null,
      interfaces,
      targetSlotIndex: this.targetSlotIndex,
      localSuspendOnPlaying: this.localSuspendOnPlaying,
      localSuspendActive: this.isLocalSuspendActive(),
      tvDanmakuScale: this.tvDanmakuScale,
      activeTvDevice: activeTv ? toPublicDevice(activeTv) : null,
      pairedDevices: Array.from(this.pairedDevices.values()).map(toPublicDevice),
      pendingPairings: Array.from(this.pendingPairings.values())
        .filter((p) => !p.approved && !p.rejected)
        .map(({ requestId, role, code, deviceHint, ip, requestedAt, expiresAt }) => ({
          requestId,
          role,
          code,
          deviceHint,
          ip,
          requestedAt,
          expiresAt,
        })),
      currentStream: this.currentStream,
      error: this.lastError,
    };
  }

  private emitStatusChanged(): void {
    const status = this.getStatus();
    this.deps.onStatusChanged?.(status);
  }

  private ensureRemoteBootstrapToken(forceNew = false): void {
    const now = Date.now();
    if (!forceNew && this.remoteBootstrap && this.remoteBootstrap.expiresAt > now + 15_000) {
      return;
    }
    const rawToken = crypto.randomBytes(20).toString('base64url');
    this.remoteBootstrap = {
      rawToken,
      tokenHash: sha256Hex(rawToken),
      expiresAt: now + REMOTE_BOOTSTRAP_TTL_MS,
    };
  }

  private ensurePadBootstrapToken(forceNew = false): void {
    if (!forceNew && this.padBootstrap && this.padBootstrap.expiresAt > Date.now()) return;
    const rawToken = crypto.randomBytes(20).toString('base64url');
    this.padBootstrap = { rawToken, tokenHash: sha256Hex(rawToken), expiresAt: Date.now() + REMOTE_BOOTSTRAP_TTL_MS };
  }

  public refreshPadPairingQr(): CastServerStatus {
    this.ensurePadBootstrapToken(true);
    const status = this.getStatus();
    this.deps.onStatusChanged?.(status);
    return status;
  }

  public refreshRemotePairingQr(): CastServerStatus {
    this.ensureRemoteBootstrapToken(true);
    const st = this.getStatus();
    this.deps.onStatusChanged?.(st);
    return st;
  }

  public async updateConfig(patch: CastConfigPatch): Promise<CastServerStatus> {
    let needRestartServer = false;
    let needRefreshStream = false;
    let needPushTvSettings = false;

    if (typeof patch.bindAddress === 'string' && patch.bindAddress.trim() !== this.bindAddress) {
      this.bindAddress = patch.bindAddress.trim();
      if (this.enabled) needRestartServer = true;
    }
    if (
      typeof patch.port === 'number' &&
      Number.isFinite(patch.port) &&
      patch.port >= 1024 &&
      patch.port <= 65535 &&
      Math.floor(patch.port) !== this.preferredPort
    ) {
      this.preferredPort = Math.floor(patch.port);
      if (this.enabled) needRestartServer = true;
    }
    if (
      typeof patch.targetSlotIndex === 'number' &&
      patch.targetSlotIndex >= 0 &&
      patch.targetSlotIndex <= 3 &&
      patch.targetSlotIndex !== this.targetSlotIndex
    ) {
      const activeTv = this.getActiveTvInternal();
      if (activeTv) {
        this.clearDevicePlayingLease(activeTv);
        this.deps.danmakuManager.releaseReceiverLeases(activeTv.deviceId);
      }
      this.clearTvWatchLease();
      this.targetSlotIndex = patch.targetSlotIndex;
      this.triedLineIds.clear();
      this.forcedLineId = undefined;
      this.recentFailTimestamps = [];
      needRefreshStream = true;
    }
    if (typeof patch.localSuspendOnPlaying === 'boolean') {
      this.localSuspendOnPlaying = patch.localSuspendOnPlaying;
    }
    if (
      typeof patch.tvDanmakuScale === 'number' &&
      patch.tvDanmakuScale >= 0.8 &&
      patch.tvDanmakuScale <= 2.4
    ) {
      this.tvDanmakuScale = Math.round(patch.tvDanmakuScale * 100) / 100;
      needPushTvSettings = true;
    }

    const wantEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : this.enabled;

    if (!wantEnabled) {
      await this.stopHttpServer();
      this.enabled = false;
      this.lastError = undefined;
      const st = this.getStatus();
      this.deps.onStatusChanged?.(st);
      return st;
    }

    if (!this.httpServer || needRestartServer) {
      await this.stopHttpServer();
      this.enabled = true;
      await this.startHttpServer();
    } else {
      this.enabled = true;
    }

    if (needRefreshStream) {
      void this.syncTargetSlotStream(true);
    } else if (needPushTvSettings) {
      this.broadcastTvSettings();
      this.broadcastRemoteState();
    }

    const st = this.getStatus();
    this.deps.onStatusChanged?.(st);
    return st;
  }

  public async stopAllCasting(): Promise<CastServerStatus> {
    for (const devId of Array.from(this.pairedDevices.keys())) {
      this.revokeDeviceInternal(devId);
    }
    this.pendingPairings.clear();
    this.remoteBootstrap = null;
    await this.stopHttpServer();
    this.enabled = false;
    this.lastError = undefined;
    const st = this.getStatus();
    this.deps.onStatusChanged?.(st);
    return st;
  }

  public async shutdown(): Promise<void> {
    await this.stopAllCasting();
  }

  private clearDevicePlayingLease(dev: PairedDeviceInternal): void {
    if (dev.playingExpiryTimer) {
      clearTimeout(dev.playingExpiryTimer);
      dev.playingExpiryTimer = null;
    }
    dev.playing = false;
    dev.lastMediaTime = null;
  }

  private armDevicePlayingLease(dev: PairedDeviceInternal): void {
    if (dev.playingExpiryTimer) {
      clearTimeout(dev.playingExpiryTimer);
      dev.playingExpiryTimer = null;
    }
    dev.playing = true;
    const ttlMs = this.deps.playingLeaseTtlMs ?? TV_WATCH_LEASE_TTL_MS;
    dev.playingExpiryTimer = setTimeout(() => {
      dev.playingExpiryTimer = null;
      if (!dev.playing) return;
      dev.playing = false;
      this.deps.watchStatsTracker.updateExternalLease(`tv:${dev.deviceId}`, null);
      this.emitStatusChanged();
      this.broadcastRemoteState();
    }, ttlMs);
  }

  private clearTvWatchLease(): void {
    this.deps.watchStatsTracker.clearExternalLeases('tv:');
  }

  private async startHttpServer(): Promise<void> {
    const interfaces = enumerateLanInterfaces(Boolean(this.deps.allowLoopbackBindForTest));
    if (interfaces.length === 0) {
      this.lastError = '未检测到可用的局域网 IPv4 网卡，请检查 Wi-Fi 或网线连接';
      recordDiagnostic('warn', 'cast', this.lastError);
      return;
    }

    let chosen = interfaces[0];
    if (this.bindAddress) {
      const exact = interfaces.find((i) => i.address === this.bindAddress);
      if (!exact) {
        this.lastError = `所选局域网网卡 (${this.bindAddress}) 当前不可用，请重新选择可用网卡`;
        recordDiagnostic('warn', 'cast', this.lastError);
        return;
      }
      chosen = exact;
    }

    this.bindAddress = chosen.address;
    this.lastError = undefined;

    for (let offset = 0; offset < MAX_PORT_PROBES; offset++) {
      const candidatePort = this.preferredPort + offset;
      if (candidatePort > 65535) break;

      const server = http.createServer((req, res) => {
        this.handleHttpRequest(req, res).catch(() => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Internal Server Error');
          } else {
            res.destroy();
          }
        });
      });
      const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

      server.on('connection', (socket) => {
        this.openSockets.add(socket);
        socket.on('close', () => {
          this.openSockets.delete(socket);
        });
      });

      server.on('upgrade', (req, socket, head) => {
        this.handleWsUpgrade(wss, req, socket as import('node:net').Socket, head);
      });

      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (err: NodeJS.ErrnoException) => {
            server.removeListener('listening', onListening);
            reject(err);
          };
          const onListening = () => {
            server.removeListener('error', onError);
            resolve();
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(candidatePort, this.bindAddress);
        });

        this.httpServer = server;
        this.wsServer = wss;
        this.actualPort = candidatePort;
        this.ensureRemoteBootstrapToken(true);
        recordDiagnostic(
          'info',
          'cast',
          `局域网大屏服务已启动：http://${this.bindAddress}:${this.actualPort}/tv`
        );
        void this.syncTargetSlotStream(true);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        try {
          wss.close();
          server.close();
        } catch {
          // Ignore
        }
        if (code === 'EADDRINUSE') {
          continue;
        }
        this.lastError = `启动局域网投屏服务失败：${err instanceof Error ? err.message : String(err)}`;
        recordDiagnostic('error', 'cast', this.lastError);
        return;
      }
    }

    this.lastError = `端口 ${this.preferredPort}..${this.preferredPort + MAX_PORT_PROBES - 1} 均被占用`;
    recordDiagnostic('error', 'cast', this.lastError);
  }

  private async stopHttpServer(): Promise<void> {
    this.serverGen++;
    this.padBootstrap = null;
    clearTimeout(this.padAuthTimer);
    this.padAuthTimer = undefined;
    this.padSessions.shutdown();
    this.resolveInFlightToken += 1;
    this.ephemeralWsTickets.clear();
    this.clearTvWatchLease();
    this.streamProxy.revokeAll();
    for (const dev of this.pairedDevices.values()) {
      this.clearDevicePlayingLease(dev);
      if (dev.role === 'tv') this.deps.danmakuManager.releaseReceiverLeases(dev.deviceId);
      dev.connected = false;
      dev.playing = false;
      for (const ws of dev.wsClients) {
        try {
          ws.close(1001, 'Server stopping');
        } catch {
          // Ignore
        }
      }
      dev.wsClients.clear();
    }
    this.currentStream = null;
    this.lastResolvedRoomSig = '';

    if (this.wsServer) {
      try {
        this.wsServer.close();
      } catch {
        // Ignore
      }
      this.wsServer = null;
    }

    const srv = this.httpServer;
    this.httpServer = null;
    this.actualPort = null;

    for (const sock of Array.from(this.openSockets)) {
      try {
        sock.destroy();
      } catch {
        // Ignore
      }
    }
    this.openSockets.clear();

    if (srv) {
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
  }

  private isValidHostHeader(req: http.IncomingMessage): boolean {
    if (!this.actualPort || !this.bindAddress) return false;
    const host = (req.headers.host || '').trim().toLowerCase();
    return host === `${this.bindAddress.toLowerCase()}:${this.actualPort}`;
  }

  private isValidSameOriginHeader(req: http.IncomingMessage): boolean {
    const expected = this.getActiveOrigin();
    if (!expected) return false;
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    return origin.toLowerCase() === expected.toLowerCase();
  }

  private authenticateRequest(
    req: http.IncomingMessage,
    expectedRole: CastDeviceRole,
    cookieOnly = false
  ): PairedDeviceInternal | null {
    const auth = req.headers.authorization;
    const rawToken = !cookieOnly && expectedRole !== 'pad' && auth?.startsWith('Bearer ')
      ? auth.slice(7).trim() : parseCookies(req.headers.cookie)[ROLE_COOKIE[expectedRole]];
    if (!rawToken) return null;
    const id = this.tokenHashToDeviceId.get(sha256Hex(rawToken));
    const dev = id && this.pairedDevices.get(id);
    if (!dev || dev.role !== expectedRole) return null;
    dev.lastSeenAt = Date.now();
    return dev;
  }

  private pruneExpiredPairings(): void {
    const now = Date.now();
    for (const [id, req] of Array.from(this.pendingPairings.entries())) {
      if (req.expiresAt <= now) {
        this.pendingPairings.delete(id);
      }
    }
    if (this.padBootstrap && this.padBootstrap.expiresAt <= now) this.padBootstrap = null;
    if (this.remoteBootstrap && this.remoteBootstrap.expiresAt <= now) {
      this.remoteBootstrap = null;
    }
  }

  // 正文和配对凭证验证后同步完成容量检查、淘汰与创建，中间不能等待异步操作。
  private admitPadDevice(deviceHint: string, ip: string) {
    const pads = [...this.pairedDevices.values()].filter(dev => dev.role === 'pad');
    if (pads.length >= MAX_PAIRED_PADS) {
      const now = Date.now();
      const oldest = pads.filter(dev => !dev.connected && dev.newlyPairedUntil <= now)
        .sort((a, b) => a.lastSeenAt - b.lastSeenAt)[0];
      if (!oldest) return null;
      this.revokeDeviceInternal(oldest.deviceId);
    }
    return this.createPairedDevice('pad', deviceHint, ip);
  }

  private createPairedDevice(
    role: CastDeviceRole,
    deviceHint: string,
    ip: string
  ): { device: PairedDeviceInternal; rawSessionToken: string } {
    // Phase 1a enforces 1 active paired TV at a time
    if (role === 'tv') {
      for (const existing of Array.from(this.pairedDevices.values())) {
        if (existing.role === 'tv') {
          this.revokeDeviceInternal(existing.deviceId);
        }
      }
    }

    const rawSessionToken = crypto.randomBytes(24).toString('base64url');
    const sessionTokenHash = sha256Hex(rawSessionToken);
    const deviceId = `${role}-${crypto.randomBytes(8).toString('hex')}`;
    const now = Date.now();
    const device: PairedDeviceInternal = {
      deviceId,
      role,
      deviceHint,
      ip,
      connected: false,
      pairedAt: now,
      pendingPadHandshakes: 0,
      newlyPairedUntil: role === 'pad' ? now + (this.deps.padFirstConnectGraceMs ?? 30_000) : 0,
      lastSeenAt: now,
      playing: false,
      sessionTokenHash,
      codecs: null,
      hevcDisabledForRoomKey: null,
      preferHlsForRoomKey: null,
      lastMediaTime: null,
      lastHeartbeatAt: 0,
      playingExpiryTimer: null,
      processedCmdIds: new Map(),
      wsClients: new Set(),
    };
    this.pairedDevices.set(deviceId, device);
    this.tokenHashToDeviceId.set(sessionTokenHash, deviceId);
    recordDiagnostic('info', 'cast', `已配对${role === 'tv' ? '大屏接收端' : role === 'pad' ? '平板' : '手机遥控器'}：${deviceHint} (${ip})`);
    return { device, rawSessionToken };
  }

  public respondPairing(requestId: string, approve: boolean): CastServerStatus {
    this.pruneExpiredPairings();
    const pending = this.pendingPairings.get(requestId);
    if (pending && !pending.approved && !pending.rejected) {
      if (approve) {
        pending.approved = true;
        if (pending.role !== 'pad') {
          pending.approvedSessionToken = this.createPairedDevice(
            pending.role, pending.deviceHint, pending.ip
          ).rawSessionToken;
        }
      } else {
        pending.rejected = true;
      }
    }
    const st = this.getStatus();
    this.deps.onStatusChanged?.(st);
    return st;
  }

  private revokeDeviceInternal(deviceId: string): void {
    const dev = this.pairedDevices.get(deviceId);
    if (!dev) return;
    this.pairedDevices.delete(deviceId);
    if (dev.role === 'pad') {
      this.padSessions.revokeDevice(deviceId);
      this.deps.danmakuManager.releaseReceiverLeases(deviceId);
    }
    this.tokenHashToDeviceId.delete(dev.sessionTokenHash);
    this.clearDevicePlayingLease(dev);
    for (const [tk, info] of Array.from(this.ephemeralWsTickets.entries())) {
      if (info.deviceId === deviceId) {
        this.ephemeralWsTickets.delete(tk);
      }
    }

    if (dev.role === 'tv') {
      this.resolveInFlightToken += 1;
      this.streamProxy.revokeTicketsForReceiver(dev.deviceId);
      this.deps.danmakuManager.releaseReceiverLeases(dev.deviceId);
      this.deps.watchStatsTracker.updateExternalLease(`tv:${dev.deviceId}`, null);
      this.currentStream = null;
      this.lastResolvedRoomSig = '';
    }

    for (const ws of Array.from(dev.wsClients)) {
      try {
        ws.send(JSON.stringify({ type: 'REVOKED' }));
        ws.close(4001, 'Device revoked');
      } catch {
        // Ignore
      }
    }
    dev.wsClients.clear();
  }

  public revokeDevice(deviceId: string): CastServerStatus {
    this.revokeDeviceInternal(deviceId);
    const st = this.getStatus();
    this.deps.onStatusChanged?.(st);
    this.broadcastRemoteState();
    return st;
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders: Record<string, string> = {}
  ): void {
    const body = Buffer.from(JSON.stringify(payload), 'utf-8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(body.byteLength),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    });
    res.end(body);
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_JSON_BODY_BYTES) {
          req.destroy();
          reject(new Error('JSON body too large'));
          return;
        }
        chunks.push(buf);
      });
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf-8').trim();
          if (!text) {
            resolve({});
            return;
          }
          const parsed = JSON.parse(text) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            reject(new Error('Invalid JSON object'));
            return;
          }
          resolve(parsed as Record<string, unknown>);
        } catch (err) {
          reject(err);
        }
      });
      req.on('error', reject);
    });
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    if (!this.isValidHostHeader(req)) {
      res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Misdirected Request: Invalid Host header');
      return;
    }

    let urlObj: URL;
    try {
      urlObj = new URL(req.url || '/', `http://${req.headers.host}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    // URL 构造函数会折叠点路径，先检查原始请求路径，避免穿越后命中允许的入口。
    const rawPath = (req.url ?? '/').split('?')[0];
    if (!rawPath.startsWith('/') || rawPath.startsWith('//') || /\\|%(?:2e|2f|5c|25)|(?:^|\/)\.\.(?:\/|$)/i.test(rawPath)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const pathname = urlObj.pathname;

    // 1. Authenticated ticket media stream proxy (/cast/media/:ticket.flv|m3u8|seg)
    if (pathname.startsWith('/cast/media/')) {
      const authorizedDeviceIds = new Set<string>();
      for (const role of ['tv', 'pad'] as const) {
        const dev = this.authenticateRequest(req, role, true);
        if (dev) authorizedDeviceIds.add(dev.deviceId);
      }
      await this.streamProxy.handleMediaRequest(req, res, authorizedDeviceIds);
      return;
    }

    // 2. Pairing & Session JSON API (/cast/api/*)
    if (pathname.startsWith('/cast/api/')) {
      await this.handleApiRequest(req, res, pathname);
      return;
    }

    // 3. Static SPA Entrypoints & Allowlisted Assets (GET/HEAD only)
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    if (pathname === '/') {
      res.writeHead(302, { Location: '/tv' });
      res.end();
      return;
    }

    await this.serveAllowlistedStatic(req, res, pathname, urlObj.search);
  }

  private async handleApiRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string
  ): Promise<void> {
    this.pruneExpiredPairings();

    if (pathname === '/cast/api/session' && req.method === 'GET') {
      let role: CastDeviceRole | null;
      try {
        const roles = new URL(req.url || '/', 'http://localhost').searchParams.getAll('role');
        role = roles.length === 1 ? parseCastRole(roles[0]) : null;
      } catch {
        this.sendJson(res, 400, { ok: false, error: 'Invalid URL' });
        return;
      }
      if (!role) return this.sendJson(res, 400, { ok: false, error: '无效设备角色' });
      const dev = this.authenticateRequest(req, role);
      if (!dev) {
        this.sendJson(res, 200, { authenticated: false, role });
        return;
      }
      this.sendJson(res, 200, {
        authenticated: true,
        role: dev.role,
        deviceId: dev.deviceId,
        deviceHint: dev.deviceHint,
      });
      return;
    }

    if (pathname === '/cast/api/pad/superchat' && req.method === 'GET') {
      if (req.headers.origin !== undefined && !this.isValidSameOriginHeader(req)) {
        return this.sendJson(res, 403, { ok: false });
      }
      const dev = this.authenticateRequest(req, 'pad');
      if (!dev) return this.sendJson(res, 401, { ok: false });
      const params = new URL(req.url!, 'http://localhost').searchParams;
      const slots = params.getAll('slotIndex');
      const leaseGens = params.getAll('leaseGen');
      const roomKeys = params.getAll('roomKey');
      if (slots.length !== 1 || !/^[0-2]$/.test(slots[0]) || leaseGens.length > 1 || roomKeys.length > 1) {
        return this.sendJson(res, 400, { ok: false });
      }
      const result = this.padSessions.getSuperChatSnapshot(dev.deviceId, Number(slots[0]), leaseGens[0], roomKeys[0]);
      return this.sendJson(res, 200, { ok: true, ...result });
    }

    // State-changing POST endpoints require strict same-origin header
    if (req.method !== 'POST' || !this.isValidSameOriginHeader(req)) {
      this.sendJson(res, 403, { ok: false, error: 'Forbidden cross-origin request' });
      return;
    }

    const generation = this.serverGen;
    let body: Record<string, unknown>;
    try {
      body = await this.readJsonBody(req);
    } catch {
      this.sendJson(res, 400, { ok: false, error: 'Malformed JSON body' });
      return;
    }

    if (generation !== this.serverGen) return this.sendJson(res, 401, { ok: false });
    this.pruneExpiredPairings();
    if (pathname.startsWith('/cast/api/pad/')) {
      const dev = this.authenticateRequest(req, 'pad');
      if (!dev) return this.sendJson(res, 401, { ok: false });
      try {
        await this.handlePadApi(dev, pathname, body, res);
      } catch {
        this.sendJson(res, 500, { ok: false, error: '平板操作失败，请稍后重试' });
      }
      return;
    }

    if (pathname === '/cast/api/pair/request') {
      const role = parseCastRole(body.role);
      if (!role) return this.sendJson(res, 400, { ok: false, error: '无效设备角色' });
      const clientIp = normalizeRemoteIp(req.socket.remoteAddress);

      if (this.pendingPairings.size >= MAX_PENDING_PAIRINGS) {
        this.sendJson(res, 429, { ok: false, error: '待确认配对请求过多，请稍后再试' });
        return;
      }

      const requestId = crypto.randomBytes(12).toString('base64url');
      const claimSecret = crypto.randomBytes(18).toString('base64url');
      const codeNum = crypto.randomInt(100000, 999999);
      const code = `${String(codeNum).slice(0, 3)}-${String(codeNum).slice(3)}`;
      const hintRaw = typeof body.deviceHint === 'string' ? body.deviceHint.trim().slice(0, 36) : '';
      const deviceHint = hintRaw || summarizeUserAgent(req.headers['user-agent'], role);
      const now = Date.now();

      this.pendingPairings.set(requestId, {
        requestId,
        role,
        code,
        deviceHint,
        ip: clientIp,
        requestedAt: now,
        expiresAt: now + PAIRING_REQUEST_TTL_MS,
        claimSecretHash: sha256Hex(claimSecret),
        approved: false,
        approvedSessionToken: null,
        rejected: false,
      });

      this.emitStatusChanged();
      this.sendJson(res, 200, {
        ok: true,
        requestId,
        claimSecret,
        code,
        expiresAt: now + PAIRING_REQUEST_TTL_MS,
      });
      return;
    }

    // Claim an approved 6-digit pairing request
    if (pathname === '/cast/api/pair/claim') {
      const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
      const claimSecret = typeof body.claimSecret === 'string' ? body.claimSecret.trim() : '';
      const entry = this.pendingPairings.get(requestId);
      if (!entry || entry.claimSecretHash !== sha256Hex(claimSecret)) {
        this.sendJson(res, 404, { ok: false, status: 'expired' });
        return;
      }
      if (entry.rejected) {
        this.pendingPairings.delete(requestId);
        this.sendJson(res, 200, { ok: true, status: 'rejected' });
        return;
      }
      if (!entry.approved) {
        this.sendJson(res, 200, { ok: true, status: 'pending' });
        return;
      }

      const role = entry.role;
      const token = role === 'pad' ? this.admitPadDevice(entry.deviceHint, entry.ip)?.rawSessionToken
        : entry.approvedSessionToken;
      if (!token) return this.sendJson(res, 409, { ok: false, error: PAD_CAPACITY_ERROR });
      this.pendingPairings.delete(requestId);
      if (role === 'pad') this.emitStatusChanged();
      const cookieName = ROLE_COOKIE[role];
      // Keep long-lived credential strictly inside HttpOnly cookie (never expose in JSON or localStorage)
      this.sendJson(
        res,
        200,
        { ok: true, status: 'approved', role },
        {
          'Set-Cookie': `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/cast; Max-Age=2592000`,
        }
      );
      return;
    }

    if (pathname === '/cast/api/pair/pad-qr' || pathname === '/cast/api/pair/remote-qr') {
      const role = pathname.endsWith('/pad-qr') ? 'pad' : 'remote';
      const bootstrap = role === 'pad' ? this.padBootstrap : this.remoteBootstrap;
      const { pairToken, deviceHint } = body;
      if (typeof pairToken !== 'string' || !pairToken.trim() ||
          (deviceHint !== undefined && typeof deviceHint !== 'string') ||
          (body.role !== undefined && body.role !== role)) {
        return this.sendJson(res, 400, { ok: false, error: '无效的配对请求' });
      }
      if (!bootstrap || bootstrap.expiresAt <= Date.now() || bootstrap.tokenHash !== sha256Hex(pairToken.trim())) {
        return this.sendJson(res, 403, {
          ok: false, error: '扫码配对凭证已失效或已被使用，请在电脑端刷新二维码或使用配对码连接',
        });
      }
      const ip = normalizeRemoteIp(req.socket.remoteAddress);
      const hint = deviceHint?.trim().slice(0, 36) || summarizeUserAgent(req.headers['user-agent'], role);
      const admitted = role === 'pad' ? this.admitPadDevice(hint, ip) : this.createPairedDevice(role, hint, ip);
      if (!admitted) return this.sendJson(res, 409, { ok: false, error: PAD_CAPACITY_ERROR });
      if (role === 'pad') this.ensurePadBootstrapToken(true);
      else this.ensureRemoteBootstrapToken(true);
      this.emitStatusChanged();
      return this.sendJson(res, 200, { ok: true, role }, {
        'Set-Cookie': `${ROLE_COOKIE[role]}=${admitted.rawSessionToken}; HttpOnly; SameSite=Strict; Path=/cast; Max-Age=2592000`,
      });
    }

    // Issue a short-lived (30s) single-use WS upgrade ticket for WebViews that omit cookies on WS upgrade
    if (pathname === '/cast/api/ws-ticket') {
      const role = parseCastRole(body.role);
      if (!role) return this.sendJson(res, 400, { ok: false, error: '无效设备角色' });
      const dev = this.authenticateRequest(req, role);
      if (!dev) {
        this.sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }
      const now = Date.now();
      for (const [k, v] of Array.from(this.ephemeralWsTickets.entries())) {
        if (v.expiresAt <= now) this.ephemeralWsTickets.delete(k);
      }
      if (role === 'pad' && [...this.ephemeralWsTickets.values()].filter(t => t.deviceId === dev.deviceId).length >= 4) {
        return this.sendJson(res, 429, { ok: false, error: '待使用的连接凭证过多' });
      }
      const rawWsTicket = crypto.randomBytes(18).toString('base64url');
      this.ephemeralWsTickets.set(sha256Hex(rawWsTicket), {
        deviceId: dev.deviceId,
        role: dev.role,
        expiresAt: now + WS_TICKET_TTL_MS,
        serverGen: this.serverGen,
      });
      this.sendJson(res, 200, { ok: true, wsTicket: rawWsTicket });
      return;
    }

    this.sendJson(res, 404, { ok: false, error: 'Unknown API endpoint' });
  }

  private async handlePadApi(
    dev: PairedDeviceInternal, pathname: string, body: Record<string, unknown>, res: http.ServerResponse
  ) {
    const { applyLibraryOperation, replayLibraryOperation, resolveLiveInputRestricted, refreshLiveStatuses } = this.deps;
    const invalid = () => this.sendJson(res, 400, { ok: false, error: '无效的频道参数' });
    if (pathname === '/cast/api/pad/live-statuses/refresh') {
      if (!refreshLiveStatuses) return this.sendJson(res, 503, { ok: false });
      await refreshLiveStatuses();
      return this.sendJson(res, 200, { ok: true });
    }
    if (body.opId !== undefined && !safePadText(body.opId)) return invalid();
    const opId = body.opId ? `pad:${dev.deviceId}:${pathname}:${body.opId}` : undefined;
    let op: ChannelLibraryOperation;
    switch (pathname) {
      case '/cast/api/pad/channels/add': {
        const { input, fallbackPlatform, group } = body;
        if (typeof input !== 'string' || !input.trim() ||
            (group !== undefined && (!safePadText(group) || !group.trim())) ||
            (fallbackPlatform !== undefined && !isLivePlatform(fallbackPlatform as ChannelPlatform))) return invalid();
        const gen = this.serverGen;
        const isCurrentDevice = () => gen === this.serverGen && this.pairedDevices.get(dev.deviceId) === dev;
        if (opId && replayLibraryOperation) {
          const replay = await replayLibraryOperation(opId);
          if (!isCurrentDevice()) return this.sendJson(res, 401, { ok: false });
          if (replay) return this.sendPadLibraryResult(res, 'add-channel', replay, true);
        }
        if (!resolveLiveInputRestricted) return this.sendJson(res, 503, { ok: false });
        if (this.pendingPadInputs >= 4) return this.sendJson(res, 429, { ok: false, error: '正在解析的链接过多' });
        this.pendingPadInputs++;
        let parsed: ResolvedLiveInput;
        try {
          parsed = await resolveLiveInputRestricted(input.trim(), fallbackPlatform as PlatformId | undefined);
        } finally {
          this.pendingPadInputs--;
        }
        if (!isCurrentDevice()) {
          return this.sendJson(res, 401, { ok: false });
        }
        if (parsed.needsPlatform) return this.sendJson(res, 200, { ok: false, needsPlatform: true });
        const target = normalizeLiveTarget(parsed.platform, parsed.roomId);
        if (!parsed.ok || !target || !isValidLiveRoomId(target.platform, target.roomId)) return invalid();
        const { platform, roomId } = target;
        const url = platform === 'xiaohongshu' ? sanitizeXiaohongshuLiveRoomUrl(parsed.url, roomId)
          : buildCanonicalUrl(platform, roomId);
        op = {
          type: 'add-channel', opId,
          channel: {
            ...target, id: crypto.randomUUID(), url, hostId: parsed.hostId, createdAt: Date.now(),
            name: safePadText(parsed.suggestedName) ? parsed.suggestedName : roomId,
            group: group?.trim() || (safePadText(parsed.suggestedCategory) ? parsed.suggestedCategory : '综合'),
            groupLocked: !!group,
          },
        };
        break;
      }
      case '/cast/api/pad/channels/pin':
        if (!isSafeChannelId(body.channelId) || typeof body.pinned !== 'boolean') return invalid();
        op = { type: 'set-pinned', channelId: body.channelId, pinned: body.pinned, opId };
        break;
      case '/cast/api/pad/channels/delete':
        if (!isSafeChannelId(body.channelId)) return invalid();
        op = { type: 'delete-channel', channelId: body.channelId, opId };
        break;
      default: return this.sendJson(res, 404, { ok: false });
    }
    if (!applyLibraryOperation) return this.sendJson(res, 503, { ok: false });
    const result = await applyLibraryOperation(op);
    this.sendPadLibraryResult(res, op.type, result);
  }

  private sendPadLibraryResult(
    res: http.ServerResponse, type: ChannelLibraryOperation['type'], result: LibraryOperationResult, replay = false
  ): void {
    const persisted = result.persisted === true;
    if (!result.ok) return this.sendJson(res, 409, { ok: false, persisted, error: '频道操作失败，请刷新后重试' });
    if (type === 'add-channel') {
      const channel = result.channel && projectPadChannelItem(result.channel, this.liveStatuses[result.channel.id]);
      if (!channel) return this.sendJson(res, 400, { ok: false, error: '无效的频道参数' });
      if (!replay) void this.deps.refreshLiveStatuses?.([channel.id]).catch(() => {});
      return this.sendJson(res, 200, { ok: true, persisted, channel });
    }
    return this.sendJson(res, 200, { ok: true, persisted });
  }

  private async serveAllowlistedStatic(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    search: string
  ): Promise<void> {
    const entry = CAST_ENTRIES.find(html => pathname.startsWith(`${html.slice(0, -5)}/`));
    if (entry) {
      res.writeHead(302, { Location: entry.slice(0, -5) + search });
      res.end();
      return;
    }
    const mappedRel = CAST_ENTRIES.includes(`${pathname}.html`) ? `${pathname}.html` : pathname;

    // Never expose desktop index.html or arbitrary paths over LAN
    if (mappedRel === '/index.html' || mappedRel.includes('..') || mappedRel.includes('\\')) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    // Safe development mode allowlist (blocks /@fs/*, /index.html, and non-cast modules)
    const devUrl = this.deps.getDevServerUrl?.();
    if (devUrl) {
      const isHtmlEntry = CAST_ENTRIES.includes(mappedRel);
      if (
        DEV_PROXY_EXACT.has(mappedRel) ||
        DEV_PROXY_ALLOW_PREFIXES.some(p => p.endsWith('/') ? mappedRel.startsWith(p)
          : mappedRel === p || mappedRel === p + '.ts' || mappedRel === p + '.tsx')
      ) {
        try {
          // Vite 在入口文件不存在时会回退到桌面 index.html。
          if (isHtmlEntry && !existsSync(path.resolve(this.deps.distDir, '..', `.${mappedRel}`))) {
            throw new Error('投屏开发入口尚未创建');
          }
          const upstream = await fetch(`${devUrl.replace(/\/+$/, '')}${mappedRel}${search}`, {
            redirect: 'error',
            headers: { Accept: isHtmlEntry ? 'text/html' : 'application/javascript, application/octet-stream' },
          });
          const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
          if (!upstream.ok || (!isHtmlEntry && /^text\/html\b/i.test(contentType))) {
            throw new Error('投屏开发资源不可用');
          }
          const arrBuf = await upstream.arrayBuffer();
          const buf = Buffer.from(arrBuf);
          res.writeHead(upstream.status, {
            'Content-Type': contentType,
            'Content-Length': String(buf.byteLength),
            'Cache-Control': 'no-store',
          });
          res.end(req.method === 'HEAD' ? undefined : buf);
          return;
        } catch {
          // Fall through to dist fallback or 404
        }
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
    }

    const distRoot = path.resolve(this.deps.distDir);
    const candidateFsPath = path.resolve(distRoot, `.${mappedRel}`);
    const allowedDistPaths = this.getAllowedDistPaths(distRoot);
    const insideDist =
      candidateFsPath.startsWith(`${distRoot}${path.sep}`) &&
      allowedDistPaths.has(mappedRel);

    if (insideDist && existsSync(candidateFsPath)) {
      try {
        const buf = await fs.readFile(candidateFsPath);
        const ext = path.extname(candidateFsPath).toLowerCase();
        const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
        const isHtml = ext === '.html';
        const headers: Record<string, string> = {
          'Content-Type': mime,
          'Content-Length': String(buf.byteLength),
          'Cache-Control': isHtml ? 'no-store' : 'public, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
        };
        if (isHtml) {
          headers['Content-Security-Policy'] =
            "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob:; connect-src 'self' ws:;";
        }
        res.writeHead(200, headers);
        if (req.method === 'HEAD') {
          res.end();
        } else {
          res.end(buf);
        }
        return;
      } catch {
        // Fall through to 404
      }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }

  private getAllowedDistPaths(distRoot: string): Set<string> {
    const entries = CAST_ENTRIES.map(name => path.join(distRoot, name));
    const sig = [distRoot, ...entries.map(file => existsSync(file) ? statSync(file).mtimeMs : 0)].join('|');
    if (this.cachedDistAssetAllowlist?.sig === sig) {
      return this.cachedDistAssetAllowlist.paths;
    }

    const allowed = new Set<string>([...CAST_ENTRIES, '/icon.png']);
    const queue: string[] = [];

    const enqueueAssetName = (assetName: string) => {
      const clean = assetName.replace(/^\/+/, '');
      const rel = `/assets/${clean}`;
      if (!allowed.has(rel)) {
        allowed.add(rel);
        if (clean.endsWith('.js') || clean.endsWith('.mjs') || clean.endsWith('.css')) {
          queue.push(path.join(distRoot, 'assets', clean));
        }
      }
    };

    for (const htmlFile of entries) {
      if (!existsSync(htmlFile)) continue;
      try {
        const html = readFileSync(htmlFile, 'utf-8');
        const re = /(?:\.\/|\/)assets\/([A-Za-z0-9._-]+)/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(html)) !== null) {
          enqueueAssetName(m[1]);
        }
      } catch {
        // Ignore read error
      }
    }

    while (queue.length > 0) {
      const filePath = queue.pop()!;
      if (!existsSync(filePath)) continue;
      try {
        const src = readFileSync(filePath, 'utf-8');
        const re =
          /(?:["'(])(?:\.\/|\/assets\/)([A-Za-z0-9._-]+\.(?:js|mjs|css|png|svg|jpg|jpeg|gif|ico|woff|woff2))(?:["')])/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(src)) !== null) {
          enqueueAssetName(m[1]);
        }
      } catch {
        // Ignore read error
      }
    }

    this.cachedDistAssetAllowlist = { sig, paths: allowed };
    return allowed;
  }

  private handleWsUpgrade(
    wss: WebSocketServer,
    req: http.IncomingMessage,
    socket: import('node:net').Socket,
    head: Buffer
  ): void {
    if (!this.isValidHostHeader(req) || !this.isValidSameOriginHeader(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    let urlObj: URL;
    try {
      urlObj = new URL(req.url || '/', `http://${req.headers.host}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (urlObj.pathname !== '/cast/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const roles = urlObj.searchParams.getAll('role');
    const role = roles.length === 1 ? parseCastRole(roles[0]) : null;
    let dev = role ? this.authenticateRequest(req, role) : null;
    if (urlObj.searchParams.has('wsTicket')) {
      const key = sha256Hex(urlObj.searchParams.get('wsTicket')!);
      const ticket = this.ephemeralWsTickets.get(key);
      this.ephemeralWsTickets.delete(key);
      const candidate = ticket && this.pairedDevices.get(ticket.deviceId);
      dev = ticket && candidate && ticket.expiresAt > Date.now() && ticket.serverGen === this.serverGen &&
        ticket.role === role && candidate.role === role && (!dev || dev.deviceId === ticket.deviceId) &&
        urlObj.searchParams.getAll('wsTicket').length === 1 ? candidate : null;
    }

    if (!dev) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const pairedDev = dev;
    if (pairedDev.role !== 'pad') {
      wss.handleUpgrade(req, socket, head, ws => this.attachAuthenticatedWs(pairedDev, ws));
      return;
    }
    // 主控只占连接总额。未握手和正在关闭的连接仍占各自的名额，直到握手通过或连接关闭。
    if (pairedDev.pendingPadHandshakes >= MAX_PENDING_PAD_HANDSHAKES ||
        pairedDev.wsClients.size >= MAX_PAD_WS_CLIENTS) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    pairedDev.pendingPadHandshakes++;
    let pending = true;
    const releaseHandshake = () => {
      if (!pending) return;
      pending = false;
      socket.removeListener('close', releaseHandshake);
      pairedDev.pendingPadHandshakes--;
    };
    socket.once('close', releaseHandshake);
    wss.handleUpgrade(req, socket, head, ws => this.attachAuthenticatedWs(pairedDev, ws, releaseHandshake));
  }

  private attachAuthenticatedWs(dev: PairedDeviceInternal, ws: WebSocket, releasePadHandshake?: () => void): void {
    dev.wsClients.add(ws);
    let pad: ReturnType<PadSessionController['attach']> | undefined;
    switch (dev.role) {
      case 'pad':
        pad = this.padSessions.attach(dev.deviceId, ws, releasePadHandshake);
        break;
      case 'tv':
        this.sendWsJson(ws, {
          type: 'TV_WELCOME', deviceId: dev.deviceId, targetSlotIndex: this.targetSlotIndex,
          settings: this.buildTvSettingsSnapshot(), stream: this.currentStream,
        });
        break;
      case 'remote':
        this.sendWsJson(ws, this.buildRemoteStateMessage());
        break;
    }
    if (dev.role !== 'pad') {
      dev.connected = true;
      dev.lastSeenAt = Date.now();
      this.emitStatusChanged();
      this.broadcastRemoteState();
    }
    ws.on('message', raw => {
      if (!dev.wsClients.has(ws) || ws.readyState !== WebSocket.OPEN) return;
      const text = Buffer.isBuffer(raw) ? raw.toString('utf-8') : String(raw);
      if (text.length > 32 * 1024) return;
      try {
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
        switch (dev.role) {
          case 'pad':
            void pad!.message(msg).catch(() => ws.close(1011, 'Pad session error'));
            break;
          case 'tv':
            dev.lastSeenAt = Date.now();
            this.handleTvWsMessage(dev, ws, msg);
            break;
          case 'remote':
            dev.lastSeenAt = Date.now();
            this.handleRemoteWsMessage(dev, ws, msg);
            break;
        }
      } catch { /* 忽略格式错误的消息 */ }
    });

    ws.on('close', () => {
      dev.wsClients.delete(ws);
      switch (dev.role) {
        case 'pad':
          releasePadHandshake?.();
          pad!.close();
          return;
        case 'tv':
          if (dev.wsClients.size) return;
          this.deps.watchStatsTracker.updateExternalLease(`tv:${dev.deviceId}`, null);
          this.deps.danmakuManager.releaseReceiverLeases(dev.deviceId);
          break;
        case 'remote':
          if (dev.wsClients.size) return;
          break;
      }
      dev.connected = false;
      this.clearDevicePlayingLease(dev);
      this.emitStatusChanged();
      this.broadcastRemoteState();
    });
    ws.on('error', () => {});
  }

  private sendWsJson(ws: WebSocket, payload: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore
    }
  }

  private broadcastToRole(role: CastDeviceRole, payload: unknown): void {
    const encoded = JSON.stringify(payload);
    for (const dev of this.pairedDevices.values()) {
      if (dev.role !== role) continue;
      for (const ws of dev.wsClients) {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(encoded);
          } catch {
            // Ignore
          }
        }
      }
    }
  }

  private buildTvSettingsSnapshot(): CastTvSettingsSnapshot {
    const state = this.deps.getPersistedState();
    const s = state.settings;
    const pane = s.panes[this.targetSlotIndex] ?? s.panes[0];
    return {
      muted: Boolean(pane?.muted && s.soloSlotIndex !== this.targetSlotIndex),
      volume: typeof pane?.volume === 'number' ? pane.volume : 1,
      fitMode: pane?.fitMode ?? 'contain',
      danmakuEnabled: pane?.danmakuEnabled ?? s.danmakuEnabled,
      danmakuArea: s.danmakuArea ?? 'half',
      danmakuOpacity: s.danmakuOpacity ?? 0.85,
      danmakuFontSize: s.danmakuFontSize ?? 18,
      danmakuScale: this.tvDanmakuScale,
      danmakuSpeed: s.danmakuSpeed ?? 1,
      danmakuMode: s.danmakuMode ?? 'scroll',
      danmakuBlockKeywords: s.danmakuBlockKeywords ?? [],
    };
  }

  private broadcastTvSettings(): void {
    this.broadcastToRole('tv', {
      type: 'TV_SETTINGS',
      targetSlotIndex: this.targetSlotIndex,
      settings: this.buildTvSettingsSnapshot(),
    });
  }

  private buildRemoteStateMessage(): Record<string, unknown> {
    const state = this.deps.getPersistedState();
    const liveChannels = state.channels.filter((c) => isLivePlatform(c.platform));
    const statuses = this.deps.getLiveStatuses?.() ?? this.liveStatuses;
    const activeTv = this.getActiveTvInternal();

    return {
      type: 'REMOTE_STATE',
      statusSeq: this.liveStatusSeq,
      targetSlotIndex: this.targetSlotIndex,
      panes: state.settings.panes.map((p) => ({
        slotIndex: p.slotIndex,
        channelId: p.channelId,
        platform: p.platform,
        title: p.title,
        hasStream: Boolean(p.url && p.platform !== 'web'),
        muted: p.muted,
        volume: p.volume ?? 1,
        danmakuEnabled: p.danmakuEnabled ?? state.settings.danmakuEnabled,
      })),
      channels: liveChannels.map((ch) => ({
        id: ch.id,
        platform: ch.platform,
        roomId: ch.roomId,
        name: ch.name,
        group: ch.group,
        pinned: Boolean(ch.pinned),
        liveStatus: statuses[ch.id]?.status ?? 'unknown',
        liveTitle: statuses[ch.id]?.title,
      })),
      tvSettings: this.buildTvSettingsSnapshot(),
      stream: this.currentStream
        ? {
            epoch: this.currentStream.epoch,
            slotIndex: this.currentStream.slotIndex,
            platform: this.currentStream.platform,
            roomId: this.currentStream.roomId,
            title: this.currentStream.title,
            anchorName: this.currentStream.anchorName,
            status: this.currentStream.status,
            error: this.currentStream.error,
            qualities: this.currentStream.qualities,
            lines: this.currentStream.lines,
            danmakuSupported: this.currentStream.danmakuSupported,
          }
        : null,
      tvOnline: Boolean(activeTv?.connected),
      tvPlaying: Boolean(activeTv?.connected && activeTv?.playing),
      tvMetrics: activeTv
        ? {
            protocol: activeTv.protocol,
            resolution: activeTv.resolution,
            latencySec: activeTv.latencySec,
          }
        : null,
    };
  }

  private broadcastRemoteState(): void {
    this.broadcastToRole('remote', this.buildRemoteStateMessage());
  }

  private handleTvWsMessage(
    dev: PairedDeviceInternal,
    _ws: WebSocket,
    msg: Record<string, unknown>
  ): void {
    const type = msg.type;

    if (type === 'TV_HELLO') {
      const probe = msg.codecs as Partial<CodecProbeResult> | undefined;
      if (probe && typeof probe === 'object') {
        dev.codecs = {
          h264: Boolean(probe.h264),
          hevc: Boolean(probe.hevc),
          av1: Boolean(probe.av1),
          mseH264: Boolean(probe.mseH264),
          mseHevc: Boolean(probe.mseHevc),
          mseAv1: Boolean(probe.mseAv1),
          workerMse: Boolean(probe.workerMse),
          userAgent: typeof probe.userAgent === 'string' ? probe.userAgent.slice(0, 180) : '',
        };
      }
      void this.syncTargetSlotStream(true);
      return;
    }

    if (type === 'TV_HEARTBEAT') {
      const msgEpoch = typeof msg.epoch === 'number' ? msg.epoch : -1;
      const msgSlot = typeof msg.slotIndex === 'number' ? msg.slotIndex : -1;
      // Strictly reject stale epoch or mismatched slot heartbeats!
      if (
        !this.currentStream ||
        msgEpoch !== this.epoch ||
        msgSlot !== this.targetSlotIndex ||
        this.currentStream.status !== 'live' ||
        !this.currentStream.platform ||
        !this.currentStream.roomId
      ) {
        return;
      }

      const playing = Boolean(msg.playing);
      const paused = Boolean(msg.paused);
      const currentTime = typeof msg.currentTime === 'number' ? msg.currentTime : NaN;
      const protocol = msg.protocol === 'HLS' ? 'HLS' : msg.protocol === 'FLV' ? 'FLV' : undefined;
      const resolution =
        typeof msg.resolution === 'string' && msg.resolution.length <= 24
          ? msg.resolution
          : undefined;
      const latencySec =
        typeof msg.latencySec === 'number' && Number.isFinite(msg.latencySec)
          ? Math.round(msg.latencySec)
          : null;

      const mediaAdvanced =
        Number.isFinite(currentTime) &&
        (dev.lastMediaTime === null || Math.abs(currentTime - dev.lastMediaTime) >= 0.08);
      if (Number.isFinite(currentTime)) {
        dev.lastMediaTime = currentTime;
      }
      dev.lastHeartbeatAt = Date.now();

      const prevSuspend = this.isLocalSuspendActive();
      const prevPlaying = dev.playing;
      if (protocol) dev.protocol = protocol;
      if (resolution) dev.resolution = resolution;
      dev.latencySec = latencySec;

      if (playing && !paused && mediaAdvanced) {
        this.armDevicePlayingLease(dev);
        const state = this.deps.getPersistedState();
        const pane = state.settings.panes[this.targetSlotIndex];
        const bookmarked = pane?.channelId
          ? state.channels.find((c) => c.id === pane.channelId)
          : undefined;
        const tvMuted = Boolean(msg.muted);
        this.deps.watchStatsTracker.updateExternalLease(
          `tv:${dev.deviceId}`,
          {
            slotIndex: this.targetSlotIndex,
            platform: this.currentStream.platform,
            roomId: this.currentStream.roomId,
            ...(this.currentStream.hostId ? { hostId: this.currentStream.hostId } : {}),
            channelId: bookmarked ? bookmarked.id : null,
            displayName:
              bookmarked?.name ||
              this.currentStream.anchorName ||
              `${PLATFORMS[this.currentStream.platform].shortName} ${this.currentStream.roomId}`,
            title: this.currentStream.title,
            category: this.currentStream.category,
            url:
              pane?.url ||
              `https://${PLATFORMS[this.currentStream.platform].domainPatterns[0]}/${this.currentStream.roomId}`,
            unmuted: !tvMuted,
            solo: true,
          },
          this.deps.playingLeaseTtlMs ?? TV_WATCH_LEASE_TTL_MS
        );
      } else if (!playing || paused) {
        this.clearDevicePlayingLease(dev);
        this.deps.watchStatsTracker.updateExternalLease(`tv:${dev.deviceId}`, null);
      }
      // When playing && !paused && !mediaAdvanced (frozen currentTime), neither playingExpiryTimer
      // nor watchStatsTracker is re-armed, so both expire together after TTL and restore desktop!

      if (this.isLocalSuspendActive() !== prevSuspend || dev.playing !== prevPlaying) {
        this.emitStatusChanged();
      }
      this.broadcastRemoteState();
      return;
    }

    if (type === 'TV_RECONNECT_REQUEST') {
      const msgEpoch = typeof msg.epoch === 'number' ? msg.epoch : -1;
      const msgSlot = typeof msg.slotIndex === 'number' ? msg.slotIndex : -1;
      if (msgEpoch !== this.epoch || msgSlot !== this.targetSlotIndex) {
        return;
      }
      const now = Date.now();
      if (now - this.lastReconnectAt < RECONNECT_MIN_INTERVAL_MS) {
        return;
      }
      this.lastReconnectAt = now;
      const reason = typeof msg.reason === 'string' ? msg.reason : 'tv-reconnect';

      // Runtime codec/container downgrade reported by TV player
      if (reason === 'hevc-decode-error' && this.currentStream?.platform && this.currentStream?.roomId) {
        dev.hevcDisabledForRoomKey = `${this.currentStream.platform}:${this.currentStream.roomId}`;
        recordDiagnostic('warn', 'cast', '大屏端上报 HEVC 硬解异常，已自动为该房间切换 H.264 兼容流');
        void this.syncTargetSlotStream(true);
        return;
      }
      if (reason === 'prefer-hls' && this.currentStream?.platform && this.currentStream?.roomId) {
        dev.preferHlsForRoomKey = `${this.currentStream.platform}:${this.currentStream.roomId}`;
        void this.syncTargetSlotStream(true);
        return;
      }

      // Circular CDN line failover on repeated disconnects or early-eof / startup-timeout
      this.recentFailTimestamps = [
        ...this.recentFailTimestamps.filter((t) => now - t < 45_000),
        now,
      ];
      const isHardFail =
        reason === 'early-eof' || reason === 'startup-timeout' || reason === 'stall-watchdog';
      if (
        (reason === 'early-eof' ||
          reason === 'startup-timeout' ||
          (isHardFail && this.recentFailTimestamps.length >= 2) ||
          this.recentFailTimestamps.length >= 3) &&
        this.advanceFallbackLine()
      ) {
        this.recentFailTimestamps = [];
      }

      void this.syncTargetSlotStream(true);
    }
  }

  private advanceFallbackLine(): boolean {
    const lines = this.currentStream?.lines || [];
    if (lines.length <= 1) return false;
    const curId =
      this.forcedLineId || lines.find((l) => l.active)?.id || lines[0]?.id;
    const curIdx = Math.max(
      0,
      lines.findIndex((l) => l.id === curId)
    );
    if (curId) this.triedLineIds.add(curId);

    let nextLine = null;
    for (let off = 1; off < lines.length; off++) {
      const cand = lines[(curIdx + off) % lines.length];
      if (cand && !this.triedLineIds.has(cand.id)) {
        nextLine = cand;
        break;
      }
    }
    if (!nextLine) {
      this.triedLineIds = new Set(curId ? [curId] : []);
      nextLine = lines[(curIdx + 1) % lines.length] || null;
    }
    if (!nextLine || nextLine.id === curId) return false;
    this.triedLineIds.add(nextLine.id);
    this.forcedLineId = nextLine.id;
    recordDiagnostic('info', 'cast', `大屏线路波动，已自动切换至备用线路「${nextLine.label}」`);
    return true;
  }

  private handleRemoteWsMessage(
    dev: PairedDeviceInternal,
    ws: WebSocket,
    msg: Record<string, unknown>
  ): void {
    if (msg.type !== 'REMOTE_COMMAND') return;
    const cmdId = typeof msg.cmdId === 'string' ? msg.cmdId.slice(0, 48) : '';
    const replay = cmdId && dev.processedCmdIds.get(cmdId);
    if (replay) {
      this.sendWsJson(ws, { type: 'REMOTE_ACK', cmdId, ...replay, deduplicated: true });
      return;
    }

    let outcome: RemoteCommandOutcome = { ok: false, error: '无效遥控指令' };
    const dispatchRemoteMutation = (cmd: CastRemoteControlCommand) => {
      if (cmd.type === 'select-channel' && !this.deps.onRemoteCommand &&
          !this.deps.getPersistedState().channels.some((ch) => ch.id === cmd.channelId && isLivePlatform(ch.platform))) {
        outcome = { ok: false, error: '频道已删除' };
        return;
      }
      this.deps.mutatePersistedState?.((prev) => applyCastRemoteCommand(prev, cmd));
      const result = this.deps.onRemoteCommand?.(cmd);
      outcome = result ? { ok: result.ok, ...(result.error ? { error: result.error } : {}) } : { ok: true };
    };

    const action = msg.action;
    if (action === 'select-slot' && typeof msg.slotIndex === 'number' && Number.isFinite(msg.slotIndex)) {
      const idx = Math.max(0, Math.min(3, Math.floor(msg.slotIndex)));
      dispatchRemoteMutation({ type: 'select-slot', slotIndex: idx });
      if (outcome.ok) void this.updateConfig({ targetSlotIndex: idx });
    } else if (action === 'select-channel' && typeof msg.channelId === 'string') {
      dispatchRemoteMutation({
        type: 'select-channel',
        slotIndex: this.targetSlotIndex,
        channelId: msg.channelId,
      });
      if (outcome.ok) {
        this.forcedLineId = undefined;
        this.triedLineIds.clear();
      }
    } else if (action === 'select-channel') {
      outcome = { ok: false, error: '无效的频道' };
    } else if (action === 'select-quality' && typeof msg.qualityId === 'string') {
      this.forcedLineId = undefined;
      this.triedLineIds.clear();
      dispatchRemoteMutation({
        type: 'select-quality',
        slotIndex: this.targetSlotIndex,
        qualityId: msg.qualityId,
      });
    } else if (action === 'select-line' && typeof msg.lineId === 'string') {
      this.forcedLineId = msg.lineId;
      dispatchRemoteMutation({
        type: 'select-line',
        slotIndex: this.targetSlotIndex,
        lineId: msg.lineId,
      });
    } else if (action === 'reload-stream') {
      outcome = { ok: true };
      this.forcedLineId = undefined;
      this.triedLineIds.clear();
      void this.syncTargetSlotStream(true);
    } else if (action === 'toggle-mute') {
      dispatchRemoteMutation({
        type: 'toggle-mute',
        slotIndex: this.targetSlotIndex,
      });
    } else if (action === 'set-volume' && typeof msg.volume === 'number' && Number.isFinite(msg.volume)) {
      dispatchRemoteMutation({
        type: 'set-volume',
        slotIndex: this.targetSlotIndex,
        volume: Math.max(0, Math.min(1, msg.volume)),
      });
    } else if (action === 'toggle-danmaku') {
      dispatchRemoteMutation({
        type: 'toggle-danmaku',
        slotIndex: this.targetSlotIndex,
      });
    } else if (action === 'update-danmaku-prefs') {
      const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
      const { danmakuArea, danmakuMode } = msg;
      const scale = finite(msg.danmakuScale);
      const prefs = {
        danmakuArea: danmakuArea === 'third' || danmakuArea === 'half' || danmakuArea === 'full' ? danmakuArea : undefined,
        danmakuMode: danmakuMode === 'scroll' || danmakuMode === 'chat' ? danmakuMode : undefined,
        danmakuOpacity: finite(msg.danmakuOpacity),
        danmakuFontSize: finite(msg.danmakuFontSize),
        danmakuSpeed: finite(msg.danmakuSpeed),
        danmakuScale: scale !== undefined && scale >= 0.8 && scale <= 2.4 ? Math.round(scale * 100) / 100 : undefined,
      } satisfies Partial<CastRemoteControlCommand>;
      if (Object.values(prefs).some((value) => value !== undefined)) {
        if (prefs.danmakuScale !== undefined) {
          this.tvDanmakuScale = prefs.danmakuScale;
          this.emitStatusChanged();
        }
        dispatchRemoteMutation({ type: 'update-danmaku-prefs', ...prefs });
        this.broadcastTvSettings();
        this.broadcastRemoteState();
      }
    }

    if (cmdId) {
      dev.processedCmdIds.set(cmdId, outcome);
      if (dev.processedCmdIds.size > 256) {
        const oldest = dev.processedCmdIds.keys().next().value;
        if (oldest !== undefined) dev.processedCmdIds.delete(oldest);
      }
      this.sendWsJson(ws, { type: 'REMOTE_ACK', cmdId, ...outcome });
    }
  }

  public notifyDesktopStateChanged(_state: PersistedState): void {
    if (!this.enabled || !this.httpServer) return;
    this.broadcastTvSettings();
    const nextSig = this.computeTargetRoomResolveSignature();
    if (nextSig !== this.lastResolvedRoomSig) {
      this.forcedLineId = undefined;
      this.triedLineIds.clear();
      this.recentFailTimestamps = [];
      void this.syncTargetSlotStream(true);
    } else {
      this.syncCastDanmakuSubscription();
      this.broadcastRemoteState();
    }
  }

  public notifyLibrarySynced(snapshot: LibrarySyncSnapshot): void {
    this.padSessions.notifyLibrarySynced(snapshot);
  }

  public notifyAuthStatusChanged(): void {
    if (this.padAuthTimer) return;
    this.padAuthTimer = setTimeout(() => {
      this.padAuthTimer = undefined;
      void this.padSessions.notifyAuthStatusChanged();
    }, 400);
    this.padAuthTimer.unref();
  }

  public notifyLiveStatusesUpdated(statuses: Record<string, LiveRoomStatus>, statusSeq?: number): void {
    if (statusSeq !== undefined && statusSeq <= this.liveStatusSeq) return;
    this.liveStatuses = statusSeq === undefined ? { ...this.liveStatuses, ...statuses } : statuses;
    this.liveStatusSeq = statusSeq ?? this.liveStatusSeq;
    this.padSessions.notifyLiveStatusesUpdated(this.liveStatusSeq);
    if (this.enabled && this.httpServer) {
      this.broadcastRemoteState();
    }
  }

  private computeTargetRoomResolveSignature(): string {
    const state = this.deps.getPersistedState();
    const pane = state.settings.panes[this.targetSlotIndex];
    if (!pane || !pane.url || pane.platform === 'web') return `idle:${this.targetSlotIndex}`;
    return [
      this.targetSlotIndex,
      pane.platform || '',
      pane.url || '',
      pane.preferredQualityId || '',
      pane.preferredLineId || '',
      state.settings.autoHighestQuality ? '1' : '0',
    ].join('|');
  }

  private syncCastDanmakuSubscription(): void {
    const activeTv = this.getActiveTvInternal();
    if (!activeTv || !activeTv.connected) return;

    const tvSettings = this.buildTvSettingsSnapshot();
    const cur = this.currentStream;
    if (
      cur &&
      cur.status === 'live' &&
      cur.platform &&
      cur.roomId &&
      tvSettings.danmakuEnabled &&
      supportsDirectDanmaku(cur.platform)
    ) {
      // Single cast danmaku lease per TV receiver (`tv:<deviceId>`) prevents cross-slot lease leaks
      void this.deps.danmakuManager.acquireLease(
        {
          leaseId: `tv:${activeTv.deviceId}`,
          kind: 'cast',
          slotIndex: this.targetSlotIndex,
          receiverId: activeTv.deviceId,
        },
        cur.platform,
        cur.roomId
      );
    } else {
      this.deps.danmakuManager.releaseReceiverLeases(activeTv.deviceId);
    }
  }

  public async syncTargetSlotStream(forceResolve = false): Promise<void> {
    if (!this.enabled || !this.httpServer) return;

    const sig = this.computeTargetRoomResolveSignature();
    if (!forceResolve && sig === this.lastResolvedRoomSig && this.currentStream) {
      return;
    }
    this.lastResolvedRoomSig = sig;

    const state = this.deps.getPersistedState();
    const pane = state.settings.panes[this.targetSlotIndex];
    const activeTv = this.getActiveTvInternal();

    const parsed =
      pane?.url && pane.platform !== 'web'
        ? parseLiveInput(pane.url, pane.platform ?? undefined)
        : null;
    const target =
      parsed && parsed.ok && isLivePlatform(parsed.platform) && parsed.roomId !== 'home'
        ? { platform: parsed.platform, roomId: parsed.roomId }
        : null;

    const nextEpoch = ++this.epoch;
    const myResolveToken = ++this.resolveInFlightToken;

    if (!target) {
      if (activeTv) {
        this.clearDevicePlayingLease(activeTv);
        this.streamProxy.revokeTicketsForReceiver(activeTv.deviceId);
        this.deps.danmakuManager.releaseReceiverLeases(activeTv.deviceId);
        this.deps.watchStatsTracker.updateExternalLease(`tv:${activeTv.deviceId}`, null);
      }
      this.currentStream = {
        epoch: nextEpoch,
        slotIndex: this.targetSlotIndex,
        platform: null,
        roomId: null,
        title: pane?.platform === 'web' ? '自由网页暂不支持流投屏，请选择五大直播平台房间' : '当前画面未打开直播间',
        status: 'idle',
        loaderType: 'standard',
        qualities: [],
        lines: [],
        danmakuSupported: false,
      };
      this.broadcastToRole('tv', { type: 'TV_STREAM', stream: this.currentStream });
      this.broadcastRemoteState();
      this.emitStatusChanged();
      return;
    }

    // If no paired TV exists yet, update metadata descriptor without minting orphan stream tickets
    if (!activeTv) {
      this.currentStream = {
        epoch: nextEpoch,
        slotIndex: this.targetSlotIndex,
        platform: target.platform,
        roomId: target.roomId,
        title: pane?.title,
        status: 'resolving',
        loaderType: 'standard',
        qualities: [],
        lines: [],
        danmakuSupported: supportsDirectDanmaku(target.platform),
      };
      this.broadcastRemoteState();
      this.emitStatusChanged();
      return;
    }

    // Reset media progress baseline on every stream re-resolve (including same-room quality/line switch)
    const roomKey = `${target.platform}:${target.roomId}`;
    const prevRoomKey =
      this.currentStream?.platform && this.currentStream?.roomId
        ? `${this.currentStream.platform}:${this.currentStream.roomId}`
        : '';
    activeTv.lastMediaTime = null;
    if (roomKey !== prevRoomKey) {
      this.clearDevicePlayingLease(activeTv);
      this.deps.danmakuManager.releaseReceiverLeases(activeTv.deviceId);
      this.deps.watchStatsTracker.updateExternalLease(`tv:${activeTv.deviceId}`, null);
      this.streamProxy.revokeTicketsForReceiver(activeTv.deviceId);
      this.emitStatusChanged();
    }

    const tvCodecs = activeTv.codecs;
    const tvSupportsMse = Boolean(tvCodecs ? tvCodecs.mseH264 : true);
    const tvSupportsHevc = Boolean(
      tvCodecs?.mseHevc && activeTv.hevcDisabledForRoomKey !== roomKey
    );
    const tvSupportsAv1 = Boolean(tvCodecs?.mseAv1);

    const streamReq: DirectStreamRequest = {
      platform: target.platform,
      roomId: target.roomId,
      ...(target.platform === 'xiaohongshu' && pane?.url ? { roomUrl: pane.url } : {}),
      qualityId: pane?.preferredQualityId,
      lineId: this.forcedLineId || pane?.preferredLineId,
      autoHighestQuality: state.settings.autoHighestQuality,
      supportsHevc: tvSupportsHevc,
      supportedCodecs: {
        hevcFlv: tvSupportsHevc,
        av1Flv: tvSupportsAv1,
      },
      enforcePublicStreamProbe: true,
      allowLoopbackProbeForTest: Boolean(this.deps.proxyOptions?.allowLoopbackForTest),
    };

    let res: DirectStreamResult;
    try {
      res = await this.deps.resolveStream(streamReq);
    } catch (err) {
      if (myResolveToken !== this.resolveInFlightToken) return;
      res = {
        ok: false,
        platform: target.platform,
        roomId: target.roomId,
        status: 'error',
        referer: '',
        qualities: [],
        lines: [],
        error: err instanceof Error ? err.message : '拉流解析异常',
      };
    }

    // Re-verify server state, token generation, and active TV device identity after async extraction!
    if (
      myResolveToken !== this.resolveInFlightToken ||
      !this.enabled ||
      !this.httpServer ||
      this.getActiveTvInternal()?.deviceId !== activeTv.deviceId
    ) {
      return;
    }

    // Revoke previous epoch tickets cleanly now that fresh stream is resolved
    this.streamProxy.revokeTicketsForReceiver(activeTv.deviceId, undefined, nextEpoch - 1);

    if (!res.ok) {
      this.clearDevicePlayingLease(activeTv);
      this.deps.watchStatsTracker.updateExternalLease(`tv:${activeTv.deviceId}`, null);
      this.currentStream = {
        epoch: nextEpoch,
        slotIndex: this.targetSlotIndex,
        platform: target.platform,
        roomId: target.roomId,
        hostId: res.hostId,
        title: res.title || pane?.title,
        anchorName: res.anchorName,
        avatarUrl: res.avatarUrl,
        coverUrl: res.coverUrl,
        category: res.category,
        status: res.status === 'offline' ? 'offline' : 'error',
        error: res.error || '拉流暂未成功',
        loaderType: 'standard',
        qualities: res.qualities || [],
        lines: res.lines || [],
        danmakuSupported: supportsDirectDanmaku(target.platform),
      };
      this.syncCastDanmakuSubscription();
      this.broadcastToRole('tv', { type: 'TV_STREAM', stream: this.currentStream });
      this.broadcastRemoteState();
      this.emitStatusChanged();
      return;
    }

    // Decouple primary container preference from AVC fallback ticket minting:
    // Bilibili/Douyin HEVC rooms may return primary `hlsUrl` + backup AVC `flvFallbackUrl` (with empty `flvUrl`).
    const forceHlsOnly = !tvSupportsMse || activeTv.preferHlsForRoomKey === roomKey;

    let flvProxyUrl: string | undefined;
    let flvFallbackProxyUrl: string | undefined;
    let hlsProxyUrl: string | undefined;

    try {
      if (res.flvUrl && !forceHlsOnly) {
        flvProxyUrl = this.streamProxy.registerRootTicket({
          kind: 'flv',
          receiverId: activeTv.deviceId,
          slotIndex: this.targetSlotIndex,
          epoch: nextEpoch,
          targetUrl: res.flvUrl,
          referer: res.referer,
        });
      }
      if (res.flvFallbackUrl && !forceHlsOnly) {
        flvFallbackProxyUrl = this.streamProxy.registerRootTicket({
          kind: 'flv',
          receiverId: activeTv.deviceId,
          slotIndex: this.targetSlotIndex,
          epoch: nextEpoch,
          targetUrl: res.flvFallbackUrl,
          referer: res.referer,
        });
      }
      if (res.hlsUrl) {
        hlsProxyUrl = this.streamProxy.registerRootTicket({
          kind: 'hls-manifest',
          receiverId: activeTv.deviceId,
          slotIndex: this.targetSlotIndex,
          epoch: nextEpoch,
          targetUrl: res.hlsUrl,
          referer: res.referer,
        });
      }
      // If client lacked MSE and room has only FLV (e.g. Douyu), still expose flvProxyUrl so client can surface clear codec hint or attempt MSE
      if (!flvProxyUrl && !hlsProxyUrl && res.flvUrl) {
        flvProxyUrl = this.streamProxy.registerRootTicket({
          kind: 'flv',
          receiverId: activeTv.deviceId,
          slotIndex: this.targetSlotIndex,
          epoch: nextEpoch,
          targetUrl: res.flvUrl,
          referer: res.referer,
        });
      }
    } catch (err) {
      // Atomic ticket rollback if any candidate stream URL failed SSRF syntax/port/IP validation
      this.streamProxy.revokeTicketsForReceiver(activeTv.deviceId, undefined, nextEpoch);
      this.clearDevicePlayingLease(activeTv);
      this.deps.watchStatsTracker.updateExternalLease(`tv:${activeTv.deviceId}`, null);
      this.currentStream = {
        epoch: nextEpoch,
        slotIndex: this.targetSlotIndex,
        platform: target.platform,
        roomId: target.roomId,
        hostId: res.hostId,
        title: res.title || pane?.title,
        anchorName: res.anchorName,
        status: 'error',
        error: err instanceof Error ? err.message : '流地址安全校验未通过',
        loaderType: 'standard',
        qualities: res.qualities || [],
        lines: res.lines || [],
        danmakuSupported: supportsDirectDanmaku(target.platform),
      };
      this.syncCastDanmakuSubscription();
      this.broadcastToRole('tv', { type: 'TV_STREAM', stream: this.currentStream });
      this.broadcastRemoteState();
      this.emitStatusChanged();
      return;
    }

    const isHuyaHevc = Boolean(
      target.platform === 'huya' &&
        res.flvUrl &&
        flvProxyUrl &&
        (/[?&]codec=265\b/i.test(res.flvUrl) || Boolean(res.flvFallbackUrl))
    );

    this.currentStream = {
      epoch: nextEpoch,
      slotIndex: this.targetSlotIndex,
      platform: target.platform,
      roomId: target.roomId,
      hostId: res.hostId,
      title: res.title || pane?.title,
      anchorName: res.anchorName,
      avatarUrl: res.avatarUrl,
      coverUrl: res.coverUrl,
      category: res.category,
      status: 'live',
      container: flvProxyUrl ? 'flv' : 'hls',
      codec: isHuyaHevc || res.flvFallbackUrl ? 'hevc' : 'avc',
      loaderType: isHuyaHevc ? 'huya-annexb-hevc' : 'standard',
      flvProxyUrl,
      flvFallbackProxyUrl,
      flvFallbackQualityId: res.flvFallbackQualityId,
      hlsProxyUrl,
      qualities: res.qualities || [],
      lines: res.lines || [],
      danmakuSupported: supportsDirectDanmaku(target.platform),
    };

    this.syncCastDanmakuSubscription();
    this.broadcastToRole('tv', {
      type: 'TV_STREAM',
      stream: this.currentStream,
      settings: this.buildTvSettingsSnapshot(),
    });
    this.broadcastRemoteState();
    this.emitStatusChanged();
  }

  public handleCastDanmakuBatch(
    receiverId: string,
    roomKey: string,
    batch: DanmakuMessage[]
  ): void {
    const dev = this.pairedDevices.get(receiverId);
    if (!dev || dev.role !== 'tv' || !dev.connected || batch.length === 0) return;
    const cur = this.currentStream;
    if (!cur || cur.status !== 'live' || !cur.platform || !cur.roomId) return;
    const activeRoomKey = `${cur.platform}:${cur.roomId.trim().toLowerCase()}`;
    if (roomKey !== activeRoomKey) return;

    const encoded = JSON.stringify({
      type: 'TV_DANMAKU_BATCH',
      slotIndex: this.targetSlotIndex,
      epoch: this.epoch,
      platform: cur.platform,
      roomId: cur.roomId,
      batch,
    });
    for (const ws of dev.wsClients) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(encoded);
        } catch {
          // Ignore
        }
      }
    }
  }

  public handleCastDanmakuStatus(receiverId: string, ev: DanmakuStatusEvent): void {
    const dev = this.pairedDevices.get(receiverId);
    if (!dev || dev.role !== 'tv' || !dev.connected) return;
    const encoded = JSON.stringify({
      type: 'TV_DANMAKU_STATUS',
      status: ev,
    });
    for (const ws of dev.wsClients) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(encoded);
        } catch {
          // Ignore
        }
      }
    }
  }
}
