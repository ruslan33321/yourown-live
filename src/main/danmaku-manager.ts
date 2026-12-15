import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { BrowserWindow, type Session } from 'electron';

const gunzipAsync = promisify(zlib.gunzip);
import WebSocket from 'ws';
import type {
  DanmakuMessage,
  DanmakuStatusEvent,
  PlatformId,
  SendDanmakuResult,
  SuperChatBadgeMeta,
  SuperChatEvent,
  SuperChatItem,
  SuperChatSnapshot,
} from '../shared/types';
import {
  buildSuperChatProjectionText,
  buildSyntheticSuperChatId,
  DEFAULT_SUPER_CHAT_DURATION_SEC,
  formatSuperChatPriceLabel,
  MAX_ROOM_SUPER_CHAT_TOMBSTONES,
  MAX_ROOM_SUPER_CHATS,
  normalizeSuperChatPrice,
  normalizeSuperChatText,
  resolveSuperChatPalette,
  sanitizeHexColor,
  sortSuperChatsNewestFirst,
} from '../shared/superchat';
import { getDirectDanmakuMaxLength, supportsDirectDanmaku, supportsDirectDanmakuSend } from '../shared/platforms';
import { recordDiagnostic } from './diagnostics';
import {
  DANMAKU_SEND_CANCELLED, DouyuDanmakuSender, isDanmakuSendValid, type DanmakuSendOptions,
} from './douyu-danmaku-sender';
import { getNativeCore, type LiveHubNativeBinding, type NativeSuperChatItem } from './native-core';
import { resolveDouyuRealRid, withRequestDeadline } from './stream-extractor';
import {
  decodeBilibiliPacketWithSc,
  decodeDouyuFrameWithSc,
  decodeHuyaFrameWithSc,
  decodeHuyaMessageBoardWupResponse,
  encodeHuyaMessageBoardWupRequest,
  parseBilibiliSuperChatListResponse,
  type DecodedFrameBatch,
  type DecodedSuperChatUpsert,
} from './superchat-decoder';

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Edg/136.0.0.0';
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const BILI_WBI_MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29,
  28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25,
  54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

// Pre-allocated byte signature to skip non-chat Douyin frames before Protobuf decoding
const DOUYIN_CHAT_SIG = Buffer.from('WebcastChatMessage');
/**
 * Messages queued per pane between flushes. The old value of 20 combined with a
 * 120ms flush capped a pane at ~166 msg/s, and a busy room silently lost the
 * rest. 200 raises the ceiling to ~1660 msg/s while keeping each IPC batch small.
 */
const MAX_PER_SLOT_BATCH = 200;

function md5(s: string): string {
  return crypto.createHash('md5').update(s).digest('hex');
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 7000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJsonWithTimeout<T>(
  url: string, init: RequestInit, timeoutMs = 7000, parentSignal?: AbortSignal
): Promise<T> {
  return withRequestDeadline(timeoutMs, async signal => {
    const response = await fetch(url, { ...init, signal });
    return await response.json() as T;
  }, parentSignal);
}

// ==================== Minimal Protobuf Wire Codec (Douyin) ====================
interface ProtoField {
  fieldNum: number;
  wireType: number;
  val?: bigint;
  buf?: Buffer;
}

function readVarint(buf: Buffer, offset: number): { val: bigint; next: number } {
  let val = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7n;
  }
  return { val, next: pos };
}

function parseProtoFields(buf: Buffer): ProtoField[] {
  const fields: ProtoField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = readVarint(buf, pos);
    if (tagRes.next <= pos) break;
    pos = tagRes.next;
    const fieldNum = Number(tagRes.val >> 3n);
    const wireType = Number(tagRes.val & 7n);
    if (fieldNum <= 0) break;
    if (wireType === 0) {
      const v = readVarint(buf, pos);
      if (v.next <= pos) break;
      pos = v.next;
      fields.push({ fieldNum, wireType, val: v.val });
    } else if (wireType === 1) {
      fields.push({ fieldNum, wireType, buf: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wireType === 2) {
      const l = readVarint(buf, pos);
      pos = l.next;
      const len = Number(l.val);
      if (len < 0 || pos + len > buf.length) break;
      fields.push({ fieldNum, wireType, buf: buf.subarray(pos, pos + len) });
      pos += len;
    } else if (wireType === 5) {
      fields.push({ fieldNum, wireType, buf: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      break;
    }
  }
  return fields;
}

function encodeVarint(n: number | bigint): Buffer {
  let v = BigInt(n);
  const out: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
}

function encodeProtoBytes(fieldNum: number, bytes: Buffer): Buffer {
  return Buffer.concat([
    encodeVarint((BigInt(fieldNum) << 3n) | 2n),
    encodeVarint(bytes.length),
    bytes,
  ]);
}

function encodeProtoVarint(fieldNum: number, val: number | bigint): Buffer {
  return Buffer.concat([encodeVarint((BigInt(fieldNum) << 3n) | 0n), encodeVarint(val)]);
}

// ==================== Minimal Tars Wire Codec (Huya) ====================
function tarsWriteHead(type: number, tag: number): Buffer {
  if (tag < 15) return Buffer.from([(tag << 4) | type]);
  return Buffer.from([(15 << 4) | type, tag]);
}

function tarsWriteInt(tag: number, val: number | bigint): Buffer {
  const n = BigInt(val);
  if (n === 0n) return tarsWriteHead(12, tag);
  if (n >= -128n && n <= 127n) {
    const b = Buffer.alloc(1);
    b.writeInt8(Number(n));
    return Buffer.concat([tarsWriteHead(0, tag), b]);
  }
  if (n >= -32768n && n <= 32767n) {
    const b = Buffer.alloc(2);
    b.writeInt16BE(Number(n));
    return Buffer.concat([tarsWriteHead(1, tag), b]);
  }
  if (n >= -2147483648n && n <= 2147483647n) {
    const b = Buffer.alloc(4);
    b.writeInt32BE(Number(n));
    return Buffer.concat([tarsWriteHead(2, tag), b]);
  }
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(n);
  return Buffer.concat([tarsWriteHead(3, tag), b]);
}

function tarsWriteString(tag: number, s: string): Buffer {
  const buf = Buffer.from(s, 'utf-8');
  if (buf.length < 256) {
    return Buffer.concat([tarsWriteHead(6, tag), Buffer.from([buf.length]), buf]);
  }
  const l = Buffer.alloc(4);
  l.writeUInt32BE(buf.length);
  return Buffer.concat([tarsWriteHead(7, tag), l, buf]);
}

function tarsWriteBytes(tag: number, buf: Buffer): Buffer {
  return Buffer.concat([
    tarsWriteHead(13, tag),
    tarsWriteHead(0, 0),
    tarsWriteInt(0, buf.length),
    buf,
  ]);
}

function tarsWriteList(tag: number, items: Buffer[]): Buffer {
  return Buffer.concat([tarsWriteHead(9, tag), tarsWriteInt(0, items.length), ...items]);
}

// ==================== Douyin Ephemeral Webmssdk Signer ====================
let cachedDouyinSdk: { ttwid: string; sdkCode: string; expiresAt: number } | null = null;
let signerWin: BrowserWindow | null = null;
let signerReadyPromise: Promise<BrowserWindow> | null = null;
let signerIdleTimer: NodeJS.Timeout | null = null;

function destroyDouyinSigner(): void {
  if (signerIdleTimer) {
    clearTimeout(signerIdleTimer);
    signerIdleTimer = null;
  }
  if (signerWin && !signerWin.isDestroyed()) {
    try {
      signerWin.destroy();
    } catch {
      // Ignore
    }
    signerWin = null;
  }
}

function touchDouyinSignerIdle(delayMs = 12_000): void {
  if (signerIdleTimer) clearTimeout(signerIdleTimer);
  signerIdleTimer = setTimeout(() => {
    destroyDouyinSigner();
  }, delayMs);
}

async function ensureDouyinSdkInfo(): Promise<{ ttwid: string; sdkCode: string }> {
  const now = Date.now();
  if (cachedDouyinSdk && now < cachedDouyinSdk.expiresAt) {
    return cachedDouyinSdk;
  }
  const homeResp = await fetchWithTimeout('https://live.douyin.com/', {
    headers: { 'User-Agent': DESKTOP_UA },
  });
  const setCookies = homeResp.headers.getSetCookie ? homeResp.headers.getSetCookie() : [];
  const ttwid =
    setCookies
      .map((c) => c.split(';')[0])
      .find((c) => c.startsWith('ttwid=')) || '';
  const html = await homeResp.text();
  const sdkMatch = html.match(/(?:https?:)?\/\/[^"'>\s]*webmssdk[^"'>\s]*\.js/);
  const sdkUrl = sdkMatch
    ? sdkMatch[0].startsWith('//')
      ? `https:${sdkMatch[0]}`
      : sdkMatch[0]
    : 'https://lf-c-flwb.bytetos.com/obj/rc-client-security/c-webmssdk/1.0.0.53/webmssdk.es5.js';

  const sdkCode = await fetchWithTimeout(sdkUrl, {
    headers: { 'User-Agent': DESKTOP_UA },
  }).then((r) => r.text());

  cachedDouyinSdk = { ttwid, sdkCode, expiresAt: now + 30 * 60 * 1000 };
  return cachedDouyinSdk;
}

async function getDouyinSignerWindow(sdkCode: string): Promise<BrowserWindow> {
  if (signerWin && !signerWin.isDestroyed()) {
    touchDouyinSignerIdle();
    return signerWin;
  }
  if (signerReadyPromise) return signerReadyPromise;

  signerReadyPromise = (async () => {
    const win = new BrowserWindow({
      width: 120,
      height: 120,
      show: false,
      webPreferences: {
        partition: 'douyin-signer',
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        images: false,
        backgroundThrottling: true,
      },
    });
    win.webContents.setUserAgent(DESKTOP_UA);
    try {
      await win.loadURL('https://live.douyin.com/robots.txt');
      await win.webContents.executeJavaScript(`(() => { ${sdkCode}; return true; })()`);
    } catch {
      try {
        await win.loadURL('about:blank');
        await win.webContents.executeJavaScript(`(() => { ${sdkCode}; return true; })()`);
      } catch (err) {
        try {
          if (!win.isDestroyed()) win.destroy();
        } catch {
          // Ignore
        }
        throw err;
      }
    }
    win.on('closed', () => {
      if (signerWin === win) signerWin = null;
    });
    signerWin = win;
    touchDouyinSignerIdle();
    return win;
  })().finally(() => {
    signerReadyPromise = null;
  });

  return signerReadyPromise;
}

async function signDouyinWsStub(
  roomId: string,
  userUniqueId: string
): Promise<{ signature: string; ttwid: string }> {
  const { ttwid, sdkCode } = await ensureDouyinSdkInfo();
  const win = await getDouyinSignerWindow(sdkCode);
  touchDouyinSignerIdle();
  const rawParams =
    `live_id=1,aid=6383,version_code=180800,webcast_sdk_version=1.0.14-beta.0,` +
    `room_id=${roomId},sub_room_id=,sub_channel_id=,did_rule=3,user_unique_id=${userUniqueId},` +
    `device_platform=web,device_type=,ac=,identity=audience`;
  const stub = md5(rawParams);
  const sigObj = (await win.webContents.executeJavaScript(`(() => {
    const ac = window.byted_acrawler || window.BDMS;
    if (!ac || typeof ac.frontierSign !== 'function') return null;
    return ac.frontierSign({ "X-MS-STUB": ${JSON.stringify(stub)} });
  })()`)) as Record<string, string> | null;
  return { signature: sigObj?.['X-Bogus'] || '', ttwid };
}

// ==================== Bilibili WBI Cache ====================
let cachedBiliWbi: { imgKey: string; subKey: string; buvid3: string; expiresAt: number } | null =
  null;

async function getBiliWbiInfo(signal?: AbortSignal): Promise<{ imgKey: string; subKey: string; buvid3: string }> {
  const now = Date.now();
  if (cachedBiliWbi && now < cachedBiliWbi.expiresAt) return cachedBiliWbi;

  const [nav, spi] = await Promise.all([
    fetchJsonWithTimeout<{ data?: { wbi_img?: { img_url?: string; sub_url?: string } } }>(
      'https://api.bilibili.com/x/web-interface/nav',
      { headers: { 'User-Agent': DESKTOP_UA } },
      7000,
      signal
    ),
    fetchJsonWithTimeout<{ data?: { b_3?: string } }>('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: { 'User-Agent': DESKTOP_UA },
    }, 7000, signal),
  ]);

  const imgKey = (nav?.data?.wbi_img?.img_url || '').split('/').pop()?.split('.')[0] || '';
  const subKey = (nav?.data?.wbi_img?.sub_url || '').split('/').pop()?.split('.')[0] || '';
  const buvid3 = spi?.data?.b_3 || '';
  cachedBiliWbi = { imgKey, subKey, buvid3, expiresAt: now + 30 * 60 * 1000 };
  return cachedBiliWbi;
}

function wbiSignQuery(
  params: Record<string, string | number>,
  imgKey: string,
  subKey: string
): string {
  const raw = imgKey + subKey;
  const mixinKey = BILI_WBI_MIXIN.map((i) => raw[i] || '')
    .join('')
    .slice(0, 32);
  const wts = Math.floor(Date.now() / 1000);
  const all: Record<string, string | number> = { ...params, wts };
  const query = Object.keys(all)
    .sort()
    .map(
      (k) =>
        `${encodeURIComponent(k)}=${encodeURIComponent(String(all[k]).replace(/[!'()*]/g, ''))}`
    )
    .join('&');
  return `${query}&w_rid=${md5(query + mixinKey)}`;
}

// ==================== Manager State ====================
export interface DanmakuLeaseDescriptor {
  leaseId: string;
  kind: 'desktop' | 'cast';
  slotIndex: number;
  receiverId?: string;
  includeSelfMark?: boolean;
  structuredSuperChat?: boolean;
}

export interface DanmakuLeaseBinding {
  leaseGeneration: number;
  deliveryRoomKey: string;
}

type CastLeaseCallback<T> = (
  lease: DanmakuLeaseDescriptor, leaseGeneration: number, deliveryRoomKey: string, event: T
) => void;

interface CastDanmakuCallbacks {
  emitCastBatch?: (receiverId: string, roomKey: string, batch: DanmakuMessage[]) => void;
  emitCastStatus?: (receiverId: string, ev: DanmakuStatusEvent) => void;
  emitCastLeaseBatch?: CastLeaseCallback<DanmakuMessage[]>;
  emitCastLeaseStatus?: CastLeaseCallback<DanmakuStatusEvent>;
  emitCastSuperChat?: CastLeaseCallback<SuperChatEvent>;
}

interface DanmakuManagerOptions extends CastDanmakuCallbacks {
  emitSuperChat?: (ev: SuperChatEvent) => void;
  emitStatus?: (ev: DanmakuStatusEvent) => void;
  getSession?: () => Session;
  sendMinIntervalMs?: number;
}

interface ActiveRoomDanmaku {
  roomKey: string;
  canonicalRoomKey: string;
  platform: PlatformId;
  roomId: string;
  realRoomId?: string;
  token: number;
  ws: WebSocket | null;
  heartbeatTimer: NodeJS.Timeout | null;
  reconnectTimer: NodeJS.Timeout | null;
  retries: number;
  stopped: boolean;
  lastState: DanmakuStatusEvent['state'];
  lastMessage?: string;
  leases: Map<string, DanmakuLeaseDescriptor>;
  refreshSuperChats?: () => void;
  onHuyaBoardRefreshHint?: () => void;
  scRetryTimer?: NodeJS.Timeout | null;
}

interface StoredSuperChatRecord {
  item: SuperChatItem;
  isJpn: boolean;
}

interface RoomSuperChatStore {
  canonicalRoomKey: string;
  platform: PlatformId;
  items: Map<string, StoredSuperChatRecord>;
  deletedIds: Set<string>;
  revision: number;
  lastActiveAt: number;
}

interface PendingSuperChatLeaseBucket {
  lease: DanmakuLeaseDescriptor;
  deliveryRoomKey: string;
  platform: PlatformId;
  roomKey: string;
  leaseGeneration: number;
  revision: number;
  upserts: Map<string, SuperChatItem>;
  deletedIds: Set<string>;
  resyncRequired: boolean;
}

const MAX_RETAINED_SC_ROOMS = 16;
const MAX_CANONICAL_ALIASES = 128;
const SC_ROOM_RETENTION_MS = 30 * 60 * 1000;

function hasNativeSuperChatDecoder(native: LiveHubNativeBinding | null, requireAuthorUid = false): boolean {
  if (!native) return false;
  try {
    const caps = native.getCoreInfo().capabilities;
    return (
      Array.isArray(caps) &&
      caps.includes('superchat-v1') &&
      (!requireAuthorUid || caps.includes('danmaku-author-uid')) &&
      typeof native.decodeDouyuFrameV2 === 'function' &&
      typeof native.decodeBilibiliPacketV2 === 'function' &&
      typeof native.decodeHuyaFrameV2 === 'function'
    );
  } catch {
    return false;
  }
}

function convertNativeSuperChats(
  raw: NativeSuperChatItem[],
  nowMs: number
): DecodedSuperChatUpsert[] {
  return raw.map((item) => {
    let ts = item.ts;
    let expiresAt = item.expiresAt;
    let durationSec = item.durationSec;
    if (typeof item.remainSec === 'number' && item.remainSec > 0 && !expiresAt) {
      expiresAt = nowMs + item.remainSec * 1000;
      const total = durationSec && durationSec > 0 ? durationSec : item.remainSec;
      durationSec = total;
      if (!ts) ts = Math.max(0, expiresAt - total * 1000);
    }
    return {
      id: item.id,
      user: item.user,
      text: item.text,
      uid: item.uid,
      price: item.price,
      durationSec,
      ts,
      expiresAt,
      headerColor: item.headerColor,
      isJpn: item.isJpn,
    };
  });
}

function buildDanmakuRoomKey(platform: PlatformId, roomId: string): string {
  return `${platform}:${roomId.trim().toLowerCase()}`;
}

export class DanmakuManager {
  private rooms = new Map<string, ActiveRoomDanmaku>();
  private douyuSender = new DouyuDanmakuSender();
  private localAuthorUids: Partial<Record<PlatformId, string>> = {};
  private leaseToRoomKey = new Map<string, string>();
  private leaseGenerationById = new Map<string, number>();
  private canonicalByRoomKey = new Map<string, string>();
  private roomSuperChats = new Map<string, RoomSuperChatStore>();
  private biliRealRidCache = new Map<string, number>();
  private sendBudgets = new Map<PlatformId, { tail: Promise<void>; nextSendAt: number }>();
  private readonly sendMinIntervalMs: number;
  private seq = 0;
  private msgSeq = 0;
  private scSeq = 0;
  private pendingByLease = new Map<
    string,
    { lease: DanmakuLeaseDescriptor; roomKey: string; leaseGeneration: number; messages: DanmakuMessage[] }
  >();
  private pendingScByLease = new Map<string, PendingSuperChatLeaseBucket>();
  private flushTimer: NodeJS.Timeout | null = null;
  /**
   * Messages dropped because a pane hit its batch ceiling. Reported on the next
   * flush so a busy room is visibly truncated rather than silently thinned.
   */
  private droppedSinceReport = 0;
  /** Timestamp of the last drop warning, so a busy room cannot flood the log. */
  private lastDropWarnAt = 0;
  private scFlushTimer: NodeJS.Timeout | null = null;
  private rendererHidden = false;
  private rendererHiddenSince = 0;
  private canonicalUpgradesWhileHidden = new Set<string>();
  private emitBatch: (batch: DanmakuMessage[]) => void;
  private emitSuperChat?: (ev: SuperChatEvent) => void;
  private emitStatus?: (ev: DanmakuStatusEvent) => void;
  private castCallbacks: CastDanmakuCallbacks;
  private getSession?: () => Session;

  constructor(
    emitBatchOrOpts: ((batch: DanmakuMessage[]) => void) |
      (DanmakuManagerOptions & { emitBatch: (batch: DanmakuMessage[]) => void }),
    options: DanmakuManagerOptions = {}
  ) {
    const opts = typeof emitBatchOrOpts === 'function' ? options : emitBatchOrOpts;
    this.emitBatch = typeof emitBatchOrOpts === 'function' ? emitBatchOrOpts : emitBatchOrOpts.emitBatch;
    this.emitSuperChat = opts.emitSuperChat;
    this.emitStatus = opts.emitStatus;
    this.castCallbacks = opts;
    this.getSession = opts.getSession;
    this.sendMinIntervalMs = opts.sendMinIntervalMs ?? 1000;
  }

  public setCastCallbacks(callbacks: CastDanmakuCallbacks): void {
    this.castCallbacks = callbacks;
  }

  private usesCastLeaseCallbacks(lease: DanmakuLeaseDescriptor): boolean {
    return Boolean(lease.kind === 'cast' && this.castCallbacks.emitCastLeaseBatch &&
      (lease.structuredSuperChat || lease.leaseId.startsWith('pad:')));
  }

  private isCurrentLeaseBinding(leaseId: string, generation: number, roomKey: string): boolean {
    return this.leaseToRoomKey.get(leaseId) === roomKey &&
      this.leaseGenerationById.get(leaseId) === generation;
  }

  public setLocalAuthorUid(platform: 'douyu' | 'bilibili', uid?: string): void {
    this.localAuthorUids[platform] = uid && /^[1-9]\d{0,19}$/.test(uid) ? uid : undefined;
  }

  public setRendererHidden(hidden: boolean): void {
    const next = Boolean(hidden);
    if (this.rendererHidden === next) return;
    this.rendererHidden = next;
    if (next) {
      this.rendererHiddenSince = Date.now();
      for (const [leaseId, bucket] of this.pendingByLease) {
        if (bucket.lease.kind === 'desktop') {
          this.pendingByLease.delete(leaseId);
        }
      }
      if (this.pendingByLease.size === 0 && this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      for (const [leaseId, bucket] of this.pendingScByLease) {
        if (bucket.lease.kind === 'desktop') this.pendingScByLease.delete(leaseId);
      }
      if (this.pendingScByLease.size === 0 && this.scFlushTimer) {
        clearTimeout(this.scFlushTimer);
        this.scFlushTimer = null;
      }
    } else {
      const hiddenDuration = this.rendererHiddenSince ? Date.now() - this.rendererHiddenSince : 0;
      this.rendererHiddenSince = 0;
      const notifiedCanonical = new Set<string>();
      for (const room of this.rooms.values()) {
        if (room.leases.size === 0) continue;
        const store = this.roomSuperChats.get(room.canonicalRoomKey);
        if (!notifiedCanonical.has(room.canonicalRoomKey)) {
          notifiedCanonical.add(room.canonicalRoomKey);
          if (store && (store.items.size > 0 || store.revision > 0)) {
            this.queueSuperChatEvent(store, [], [...store.deletedIds], { resyncRequired: true, desktopOnly: true });
          }
        }
        if (store?.revision === 0 && this.canonicalUpgradesWhileHidden.has(room.roomKey)) {
          this.queueSuperChatEvent(store, [], [], { resyncRequired: true, desktopOnly: true, onlyRoom: room });
        }
        if (hiddenDuration >= 12_000 && room.refreshSuperChats &&
            Array.from(room.leases.values()).some(lease => lease.kind === 'desktop')) {
          room.refreshSuperChats();
        }
      }
      this.canonicalUpgradesWhileHidden.clear();
    }
  }

  private isRoomActive(entry: ActiveRoomDanmaku, ws?: WebSocket): boolean {
    return (
      !entry.stopped &&
      (!ws || entry.ws === ws) &&
      this.rooms.get(entry.roomKey)?.token === entry.token
    );
  }

  private shouldDecodeRoom(entry: ActiveRoomDanmaku): boolean {
    for (const lease of entry.leases.values()) {
      if (lease.kind === 'cast') return true;
      if (lease.kind === 'desktop' && !this.rendererHidden) return true;
    }
    return false;
  }

  private notifyLeaseStatus(
    lease: DanmakuLeaseDescriptor,
    roomKey: string,
    state: DanmakuStatusEvent['state'],
    platform?: PlatformId,
    message?: string,
    leaseGeneration = this.leaseGenerationById.get(lease.leaseId) ?? 1
  ): void {
    const ev: DanmakuStatusEvent = {
      slotIndex: lease.slotIndex,
      state,
      platform,
      message,
    };
    if (lease.kind === 'desktop') {
      this.emitStatus?.(ev);
    } else if (this.usesCastLeaseCallbacks(lease)) {
      this.castCallbacks.emitCastLeaseStatus?.(lease, leaseGeneration, roomKey, ev);
    } else if (lease.receiverId) {
      this.castCallbacks.emitCastStatus?.(lease.receiverId, ev);
    }
  }

  private notifyRoomStatus(
    entry: ActiveRoomDanmaku,
    state: DanmakuStatusEvent['state'],
    message?: string
  ): void {
    entry.lastState = state;
    entry.lastMessage = message;
    for (const lease of entry.leases.values()) {
      this.notifyLeaseStatus(lease, entry.roomKey, state, entry.platform, message);
    }
  }

  private enqueueRoom(
    entry: ActiveRoomDanmaku,
    user: string,
    text: string,
    color?: string,
    authorUid?: unknown,
    superChat?: SuperChatBadgeMeta
  ): void {
    if (!this.shouldDecodeRoom(entry)) return;
    const clean = superChat ? normalizeSuperChatText(text) : text.replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const cleanUser = user.trim();
    const cleanText = superChat ? clean : clean.slice(0, 80);
    const localUid = this.localAuthorUids[entry.platform];
    const isSelf = localUid !== undefined && (
      authorUid === localUid ||
      (typeof authorUid === 'number' && Number.isSafeInteger(authorUid) && String(authorUid) === localUid)
    );
    const ts = Date.now();
    this.msgSeq += 1;
    const seqId = this.msgSeq;
    let queuedAny = false;

    for (const lease of entry.leases.values()) {
      if (lease.kind === 'desktop' && this.rendererHidden) continue;
      const leaseGeneration = this.leaseGenerationById.get(lease.leaseId) ?? 1;
      const perLease = this.usesCastLeaseCallbacks(lease);
      let bucket = this.pendingByLease.get(lease.leaseId);
      if (!bucket || bucket.leaseGeneration !== leaseGeneration || bucket.roomKey !== entry.roomKey) {
        bucket = { lease, roomKey: entry.roomKey, leaseGeneration, messages: [] };
        this.pendingByLease.set(lease.leaseId, bucket);
      }
      if (bucket.messages.length >= MAX_PER_SLOT_BATCH) {
        const isScMsg = (m: DanmakuMessage) =>
          Boolean(m.superChat) || (m.color === '#fbbf24' && m.text.startsWith('[SC'));
        const normalIdx = bucket.messages.findIndex((m) => !isScMsg(m));
        if (normalIdx >= 0) {
          bucket.messages.splice(normalIdx, 1);
        } else if (superChat) {
          bucket.messages.shift();
        } else {
          // Bucket is already full of SC projections; drop incoming normal message instead of evicting SC
          this.droppedSinceReport += 1;
          continue;
        }
        // Whichever branch evicted something, one message is lost this flush.
        this.droppedSinceReport += 1;
      }
      if (lease.kind === 'cast' && !lease.structuredSuperChat && superChat) {
        bucket.messages.push({
          id: `dm-${lease.slotIndex}-${seqId}`,
          slotIndex: lease.slotIndex,
          platform: entry.platform,
          user: cleanUser,
          text: buildSuperChatProjectionText({ priceLabel: superChat.priceLabel, text: cleanText }),
          color: '#fbbf24',
          ts,
        });
      } else {
        bucket.messages.push({
          id: `dm-${lease.slotIndex}-${seqId}`,
          slotIndex: lease.slotIndex,
          platform: entry.platform,
          user: cleanUser,
          text: cleanText,
          color,
          ...(lease.kind === 'desktop' || perLease ? { deliveryRoomKey: entry.roomKey } : {}),
          ...(isSelf && (lease.kind === 'desktop' || lease.includeSelfMark) ? { isSelf: true } : {}),
          ...(superChat ? { superChat } : {}),
          ts,
        });
      }
      queuedAny = true;
    }

    if (queuedAny && !this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        if (this.pendingByLease.size === 0) return;

        const desktopBatch: DanmakuMessage[] = [];
        const castByReceiverRoom = new Map<
          string,
          { receiverId: string; roomKey: string; messages: DanmakuMessage[] }
        >();

        const buckets = Array.from(this.pendingByLease.values());
        this.pendingByLease.clear();
        for (const { lease, roomKey, leaseGeneration, messages } of buckets) {
          if (messages.length === 0) continue;
          if (lease.kind === 'desktop') {
            if (!this.rendererHidden) {
              desktopBatch.push(...messages);
            }
          } else if (this.usesCastLeaseCallbacks(lease)) {
            if (this.isCurrentLeaseBinding(lease.leaseId, leaseGeneration, roomKey)) {
              this.castCallbacks.emitCastLeaseBatch?.(lease, leaseGeneration, roomKey, messages);
            }
          } else if (lease.receiverId) {
            const key = `${lease.receiverId}|${roomKey}`;
            let group = castByReceiverRoom.get(key);
            if (!group) {
              group = { receiverId: lease.receiverId, roomKey, messages: [] };
              castByReceiverRoom.set(key, group);
            }
            group.messages.push(...messages);
          }
        }

        if (this.droppedSinceReport > 0) {
          // Throttled: a sustained overflow would otherwise log every flush.
          const now = Date.now();
          if (now - this.lastDropWarnAt >= 30_000) {
            this.lastDropWarnAt = now;
            console.warn(
              `[danmaku] 弹幕过快，本次丢弃 ${this.droppedSinceReport} 条（每个分屏每批上限 ${MAX_PER_SLOT_BATCH}）`
            );
          }
          this.droppedSinceReport = 0;
        }

        if (desktopBatch.length > 0) {
          this.emitBatch(desktopBatch);
        }
        for (const { receiverId, roomKey, messages } of castByReceiverRoom.values()) {
          this.castCallbacks.emitCastBatch?.(receiverId, roomKey, messages);
        }
      }, 120);
    }
  }

  private pruneRetainedSuperChatStores(nowMs = Date.now()): void {
    if (this.roomSuperChats.size <= MAX_RETAINED_SC_ROOMS) return;
    const activeCanonical = new Set<string>();
    for (const room of this.rooms.values()) {
      activeCanonical.add(room.canonicalRoomKey);
    }
    const candidates = Array.from(this.roomSuperChats.values())
      .filter((s) => !activeCanonical.has(s.canonicalRoomKey))
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);
    for (const store of candidates) {
      if (
        this.roomSuperChats.size <= MAX_RETAINED_SC_ROOMS &&
        nowMs - store.lastActiveAt < SC_ROOM_RETENTION_MS
      ) {
        break;
      }
      this.roomSuperChats.delete(store.canonicalRoomKey);
    }
  }

  private getOrCreateSuperChatStore(
    canonicalRoomKey: string,
    platform: PlatformId
  ): RoomSuperChatStore {
    let store = this.roomSuperChats.get(canonicalRoomKey);
    if (!store) {
      store = {
        canonicalRoomKey,
        platform,
        items: new Map(),
        deletedIds: new Set(),
        revision: 0,
        lastActiveAt: Date.now(),
      };
      this.roomSuperChats.set(canonicalRoomKey, store);
      this.pruneRetainedSuperChatStores();
    } else {
      store.lastActiveAt = Date.now();
    }
    return store;
  }

  private bindCanonicalRoomKey(
    entry: ActiveRoomDanmaku,
    platform: PlatformId,
    realRoomId: string
  ): void {
    const cleanId = realRoomId.trim();
    if (!cleanId) return;
    entry.realRoomId = cleanId;
    const nextCanonical = buildDanmakuRoomKey(platform, cleanId);
    this.canonicalByRoomKey.set(entry.roomKey, nextCanonical);
    while (this.canonicalByRoomKey.size > MAX_CANONICAL_ALIASES) {
      const oldestKey = this.canonicalByRoomKey.keys().next().value;
      if (oldestKey === undefined) break;
      this.canonicalByRoomKey.delete(oldestKey);
    }
    if (entry.canonicalRoomKey === nextCanonical) return;

    const prevCanonical = entry.canonicalRoomKey;
    entry.canonicalRoomKey = nextCanonical;

    const prevStore = this.roomSuperChats.get(prevCanonical);
    const nextStore = this.getOrCreateSuperChatStore(nextCanonical, platform);
    let storeChanged = false;
    if (prevStore && prevStore !== nextStore) {
      for (const id of prevStore.deletedIds) {
        if (!nextStore.deletedIds.has(id)) storeChanged = true;
        nextStore.deletedIds.add(id);
        if (nextStore.items.delete(id)) storeChanged = true;
      }
      for (const [id, rec] of prevStore.items.entries()) {
        if (nextStore.deletedIds.has(id)) continue;
        const existing = nextStore.items.get(id);
        if (!existing || (existing.isJpn && !rec.isJpn)) {
          storeChanged = true;
          nextStore.items.set(id, {
            item: { ...rec.item, roomKey: nextCanonical },
            isJpn: rec.isJpn,
          });
        }
      }
      if (storeChanged) {
        this.trimSuperChatStore(nextStore);
        nextStore.revision += 1;
      }
      this.roomSuperChats.delete(prevCanonical);
    }

    if (this.rendererHidden && Array.from(entry.leases.values()).some(lease => lease.kind === 'desktop')) {
      this.canonicalUpgradesWhileHidden.add(entry.roomKey);
    }
    // 保留迁入新规范房间的排队投影，剔除合并后已撤回或淘汰的条目。
    for (const leaseId of entry.leases.keys()) {
      const bucket = this.pendingByLease.get(leaseId);
      if (bucket) {
        bucket.messages = bucket.messages.filter(message => !message.superChat || nextStore.items.has(message.superChat.id));
      }
    }
    this.purgePendingDanmakuSuperChats(nextCanonical, nextStore.deletedIds);
    this.queueSuperChatEvent(nextStore, [], [...nextStore.deletedIds], {
      resyncRequired: true,
      onlyRoom: storeChanged ? undefined : entry,
    });
  }

  private trimSuperChatStore(store: RoomSuperChatStore): void {
    if (store.items.size > MAX_ROOM_SUPER_CHATS) {
      const sorted = sortSuperChatsNewestFirst(
        Array.from(store.items.values()).map((r) => r.item)
      );
      const keep = new Set(sorted.slice(0, MAX_ROOM_SUPER_CHATS).map((i) => i.id));
      for (const id of Array.from(store.items.keys())) {
        if (!keep.has(id)) store.items.delete(id);
      }
    }
    while (store.deletedIds.size > MAX_ROOM_SUPER_CHAT_TOMBSTONES) {
      const oldest = store.deletedIds.values().next().value;
      if (oldest === undefined) break;
      store.deletedIds.delete(oldest);
    }
  }

  private queueSuperChatEvent(
    store: RoomSuperChatStore,
    upserts: SuperChatItem[],
    deletedIds: string[],
    { resyncRequired = false, desktopOnly = false, onlyRoom }: {
      resyncRequired?: boolean;
      desktopOnly?: boolean;
      onlyRoom?: ActiveRoomDanmaku;
    } = {}
  ): void {
    let queuedAny = false;
    const seenLeaseIds = new Set<string>();

    // 规范房间的数据变化同步到所有别名，单个别名改绑时可只通知自己的租约。
    for (const room of onlyRoom ? [onlyRoom] : this.rooms.values()) {
      if (room.canonicalRoomKey !== store.canonicalRoomKey) continue;
      for (const lease of room.leases.values()) {
        const canReceive = lease.kind === 'desktop'
          ? !this.rendererHidden && this.emitSuperChat
          : !desktopOnly && lease.structuredSuperChat && this.castCallbacks.emitCastSuperChat;
        if (!canReceive || seenLeaseIds.has(lease.leaseId)) continue;
        seenLeaseIds.add(lease.leaseId);
        const leaseGen = this.leaseGenerationById.get(lease.leaseId) ?? 1;
        let bucket = this.pendingScByLease.get(lease.leaseId);
        if (
          !bucket ||
          bucket.roomKey !== store.canonicalRoomKey ||
          bucket.leaseGeneration !== leaseGen
        ) {
          bucket = {
            lease,
            deliveryRoomKey: room.roomKey,
            platform: store.platform,
            roomKey: store.canonicalRoomKey,
            leaseGeneration: leaseGen,
            revision: store.revision,
            upserts: new Map(),
            deletedIds: new Set(),
            resyncRequired,
          };
          this.pendingScByLease.set(lease.leaseId, bucket);
        }
        bucket.revision = store.revision;
        if (resyncRequired) bucket.resyncRequired = true;
        for (const item of upserts) {
          bucket.deletedIds.delete(item.id);
          if (bucket.upserts.size >= MAX_ROOM_SUPER_CHATS && !bucket.upserts.has(item.id)) {
            bucket.resyncRequired = true;
          } else {
            bucket.upserts.set(item.id, item);
          }
        }
        for (const delId of deletedIds) {
          bucket.upserts.delete(delId);
          bucket.deletedIds.add(delId);
        }
        queuedAny = true;
      }
    }

    if (queuedAny && !this.scFlushTimer) {
      this.scFlushTimer = setTimeout(() => this.flushSuperChatEvents(), 80);
    }
  }

  private flushSuperChatEvents(): void {
    if (this.scFlushTimer) clearTimeout(this.scFlushTimer);
    this.scFlushTimer = null;
    const buckets = Array.from(this.pendingScByLease.values());
    this.pendingScByLease.clear();
    for (const b of buckets) {
      if (!this.isCurrentLeaseBinding(b.lease.leaseId, b.leaseGeneration, b.deliveryRoomKey)) continue;
      if (b.lease.kind === 'desktop' && this.rendererHidden) continue;
      const ev: SuperChatEvent = {
        slotIndex: b.lease.slotIndex,
        deliveryRoomKey: b.deliveryRoomKey,
        platform: b.platform,
        roomKey: b.roomKey,
        leaseGeneration: b.leaseGeneration,
        revision: b.revision,
        ...(b.upserts.size > 0 ? { upserts: Array.from(b.upserts.values()) } : {}),
        ...(b.deletedIds.size > 0 ? { deletedIds: Array.from(b.deletedIds) } : {}),
        ...(b.resyncRequired ? { resyncRequired: true } : {}),
      };
      if (b.lease.kind === 'desktop') {
        this.emitSuperChat?.(ev);
      } else if (b.lease.structuredSuperChat) {
        this.castCallbacks.emitCastSuperChat?.(b.lease, b.leaseGeneration, b.deliveryRoomKey, ev);
      }
    }
  }

  private purgePendingDanmakuSuperChats(canonicalRoomKey: string, deletedIds: Set<string>): void {
    if (deletedIds.size === 0) return;
    for (const room of this.rooms.values()) {
      if (room.canonicalRoomKey !== canonicalRoomKey) continue;
      for (const lease of room.leases.values()) {
        const bucket = this.pendingByLease.get(lease.leaseId);
        if (!bucket) continue;
        bucket.messages = bucket.messages.filter(
          (m) => !m.superChat || !deletedIds.has(m.superChat.id)
        );
      }
    }
  }

  private applyDecodedSuperChats(
    entry: ActiveRoomDanmaku,
    rawUpserts: DecodedSuperChatUpsert[],
    deletedIds: string[],
    options: { projectToDanmaku: boolean; nowMs?: number }
  ): void {
    if (rawUpserts.length === 0 && deletedIds.length === 0) return;
    const nowMs = options.nowMs ?? Date.now();
    const store = this.getOrCreateSuperChatStore(entry.canonicalRoomKey, entry.platform);
    const changedUpserts: SuperChatItem[] = [];
    const projectedLiveItems: { item: SuperChatItem; uid?: string | number }[] = [];
    const appliedDeletes: string[] = [];
    const batchDeletedSet = new Set<string>();

    // 1. Apply tombstones first so same-batch add+delete never projects a revoked SC
    for (const rawDelId of deletedIds) {
      const delId = rawDelId.trim();
      if (!delId) continue;
      batchDeletedSet.add(delId);
      if (!store.deletedIds.has(delId)) appliedDeletes.push(delId);
      store.deletedIds.add(delId);
      store.items.delete(delId);
    }

    if (batchDeletedSet.size > 0) {
      this.purgePendingDanmakuSuperChats(store.canonicalRoomKey, batchDeletedSet);
    }

    // 2. Apply upserts against tombstones and existing items
    for (const raw of rawUpserts) {
      const cleanText = normalizeSuperChatText(raw.text);
      if (!cleanText) continue;
      const cleanUser = raw.user.trim();
      const price = normalizeSuperChatPrice(raw.price);
      const ts = typeof raw.ts === 'number' && Number.isFinite(raw.ts) && raw.ts > 0 ? raw.ts : nowMs;
      const durationSec =
        typeof raw.durationSec === 'number' && raw.durationSec > 0
          ? Math.round(raw.durationSec)
          : DEFAULT_SUPER_CHAT_DURATION_SEC;
      const expiresAt =
        typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) && raw.expiresAt > 0
          ? raw.expiresAt
          : ts + durationSec * 1000;
      const id =
        raw.id && raw.id.trim()
          ? raw.id.trim()
          : buildSyntheticSuperChatId(entry.platform, cleanUser, cleanText, ts, price);

      if (store.deletedIds.has(id)) continue;

      const isJpn = Boolean(raw.isJpn);
      const existing = store.items.get(id);
      if (existing) {
        if (isJpn && !existing.isJpn) continue;
        if (
          existing.item.text === cleanText &&
          existing.item.user === cleanUser &&
          existing.item.price === price &&
          existing.isJpn === isJpn
        ) {
          if (expiresAt !== existing.item.expiresAt) {
            const updated: SuperChatItem = { ...existing.item, expiresAt };
            existing.item = updated;
            changedUpserts.push(updated);
          }
          continue;
        }
      }

      const palette = resolveSuperChatPalette(price, raw.bgColor, raw.headerColor);
      const item: SuperChatItem = {
        id,
        platform: entry.platform,
        roomKey: store.canonicalRoomKey,
        user: cleanUser,
        text: cleanText,
        ...(price !== undefined ? { price } : {}),
        priceLabel: formatSuperChatPriceLabel(price),
        durationSec,
        receivedSeq: existing?.item.receivedSeq ?? ++this.scSeq,
        ts,
        expiresAt,
        bgColor: sanitizeHexColor(raw.bgColor) || palette.bgColor,
        headerColor: sanitizeHexColor(raw.headerColor) || palette.headerColor,
      };
      store.items.set(id, { item, isJpn });
      changedUpserts.push(item);
      if (!existing && options.projectToDanmaku) {
        projectedLiveItems.push({ item, uid: raw.uid });
      }
    }

    // Always trim tombstones even when deleting unknown IDs
    this.trimSuperChatStore(store);

    if (changedUpserts.length === 0 && appliedDeletes.length === 0) return;

    store.revision += 1;
    store.lastActiveAt = nowMs;

    this.queueSuperChatEvent(store, changedUpserts, appliedDeletes);
    if (appliedDeletes.length > 0) this.flushSuperChatEvents();

    if (projectedLiveItems.length > 0) {
      for (const room of this.rooms.values()) {
        if (room.canonicalRoomKey !== store.canonicalRoomKey) continue;
        for (const { item: sc, uid } of projectedLiveItems) {
          if (store.deletedIds.has(sc.id)) continue;
          this.enqueueRoom(room, sc.user, sc.text, '#fbbf24', uid, {
            id: sc.id,
            price: sc.price,
            priceLabel: sc.priceLabel,
            bgColor: sc.bgColor,
            headerColor: sc.headerColor,
          });
        }
      }
    }
  }

  private applyDecodedFrameBatch(
    entry: ActiveRoomDanmaku,
    batch: DecodedFrameBatch,
    projectScToDanmaku = true
  ): void {
    for (let i = 0; i < batch.messages.length; i++) {
      const it = batch.messages[i];
      this.enqueueRoom(entry, it.user, it.text, it.color, it.uid);
    }
    if (batch.superChats.length > 0 || batch.deletedSuperChatIds.length > 0) {
      this.applyDecodedSuperChats(entry, batch.superChats, batch.deletedSuperChatIds, {
        projectToDanmaku: projectScToDanmaku,
      });
    }
    if (batch.huyaBoardRefreshHint) {
      if (entry.onHuyaBoardRefreshHint) {
        entry.onHuyaBoardRefreshHint();
      } else {
        recordDiagnostic(
          'info',
          'danmaku',
          `[huya#${entry.realRoomId || entry.roomId}] 收到虎牙留言板刷新通知 (uri=2001314)`
        );
      }
    }
  }

  public getSlotSuperChatSnapshot(slotIndex: number): SuperChatSnapshot | null {
    return this.getLeaseSuperChatSnapshot(`desktop:slot-${slotIndex}`);
  }

  public getLeaseSuperChatSnapshot(leaseId: string): SuperChatSnapshot | null {
    const roomKey = this.leaseToRoomKey.get(leaseId);
    if (!roomKey) return null;
    const room = this.rooms.get(roomKey);
    const lease = room?.leases.get(leaseId);
    if (!room || !lease) return null;
    const canonicalKey = room.canonicalRoomKey;
    const store = this.roomSuperChats.get(canonicalKey);
    const leaseGeneration = this.leaseGenerationById.get(leaseId) ?? 1;
    const items = store
      ? sortSuperChatsNewestFirst(Array.from(store.items.values()).map((r) => r.item)).slice(
          0,
          MAX_ROOM_SUPER_CHATS
        )
      : [];
    return {
      slotIndex: lease.slotIndex,
      deliveryRoomKey: room.roomKey,
      platform: room.platform,
      roomId: room.realRoomId || room.roomId,
      roomKey: canonicalKey,
      leaseGeneration,
      revision: store?.revision ?? 0,
      items,
    };
  }

  private safeTerminateWs(ws: WebSocket | null): void {
    if (!ws) return;
    try {
      ws.removeAllListeners();
      // Keep a no-op error listener: ws.terminate() on a CONNECTING socket asynchronously emits 'error'
      ws.on('error', () => {});
      ws.terminate();
    } catch {
      // Ignore
    }
  }

  private safeSendWs(ws: WebSocket, payload: Buffer): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(payload);
    } catch {
      // Ignore send errors on closing/broken sockets
    }
  }

  private destroyRoomEntry(entry: ActiveRoomDanmaku): void {
    entry.stopped = true;
    if (entry.heartbeatTimer) {
      clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = null;
    }
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    if (entry.scRetryTimer) {
      clearTimeout(entry.scRetryTimer);
      entry.scRetryTimer = null;
    }
    this.safeTerminateWs(entry.ws);
    entry.ws = null;
    if (this.rooms.get(entry.roomKey) === entry) {
      this.rooms.delete(entry.roomKey);
    }
    const hasDouyin = Array.from(this.rooms.values()).some((r) => r.platform === 'douyin');
    if (!hasDouyin && signerWin && !signerWin.isDestroyed()) {
      touchDouyinSignerIdle(3_000);
    }
  }

  public releaseLease(leaseId: string): void {
    const cleanId = leaseId.trim();
    const roomKey = this.leaseToRoomKey.get(cleanId);
    const generation = this.leaseGenerationById.get(cleanId) ?? 1;
    this.leaseToRoomKey.delete(cleanId);
    this.pendingByLease.delete(cleanId);
    this.pendingScByLease.delete(cleanId);
    if (!cleanId.startsWith('desktop:') && !cleanId.startsWith('pad:')) {
      this.leaseGenerationById.delete(cleanId);
    }
    if (!roomKey) return;

    const room = this.rooms.get(roomKey);
    if (!room) return;
    const lease = room.leases.get(cleanId);
    room.leases.delete(cleanId);
    if (room.leases.size === 0) {
      this.destroyRoomEntry(room);
    }
    if (lease) this.notifyLeaseStatus(lease, roomKey, 'disconnected', room.platform, undefined, generation);
  }

  public releaseReceiverLeases(receiverId: string): void {
    for (const room of Array.from(this.rooms.values())) {
      for (const lease of Array.from(room.leases.values())) {
        if (lease.kind === 'cast' && lease.receiverId === receiverId) {
          this.releaseLease(lease.leaseId);
        }
      }
    }
    const prefix = `pad:${receiverId}:slot-`;
    for (const id of this.leaseGenerationById.keys()) {
      if (id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length))) this.leaseGenerationById.delete(id);
    }
  }

  public releaseDesktopLeases(): void {
    for (const room of Array.from(this.rooms.values())) {
      for (const lease of Array.from(room.leases.values())) {
        if (lease.kind === 'desktop') {
          this.releaseLease(lease.leaseId);
        }
      }
    }
  }

  public async acquireLease(
    lease: DanmakuLeaseDescriptor,
    platform: PlatformId,
    roomId: string,
    forceReconnect = false,
    publishBinding?: (binding: DanmakuLeaseBinding) => void
  ): Promise<{ ok: boolean; error?: string } & Partial<DanmakuLeaseBinding>> {
    const targetRoomKey = buildDanmakuRoomKey(platform, roomId);
    const prevRoomKey = this.leaseToRoomKey.get(lease.leaseId);
    const prevGen = this.leaseGenerationById.get(lease.leaseId) ?? 0;
    const switchedRoom = Boolean(prevRoomKey && prevRoomKey !== targetRoomKey);

    if (switchedRoom) {
      this.releaseLease(lease.leaseId);
    }
    // Advance generation whenever binding a new/re-acquired lease (including after stopSlot -> startSlot)
    const leaseGeneration = prevGen === 0 || !prevRoomKey || switchedRoom ? prevGen + 1 : prevGen;
    this.leaseGenerationById.set(lease.leaseId, leaseGeneration);
    const binding = { leaseGeneration, deliveryRoomKey: targetRoomKey };

    if (!supportsDirectDanmaku(platform)) {
      this.releaseLease(lease.leaseId);
      this.notifyLeaseStatus(
        lease,
        targetRoomKey,
        'disconnected',
        platform,
        '小红书暂不支持直连弹幕，切网页模式可看/发评论',
        leaseGeneration
      );
      return { ok: true };
    }

    const existingRoom = this.rooms.get(targetRoomKey);
    if (existingRoom && !existingRoom.stopped && !forceReconnect) {
      existingRoom.leases.set(lease.leaseId, lease);
      this.leaseToRoomKey.set(lease.leaseId, targetRoomKey);
      publishBinding?.(binding);
      if (!this.isCurrentLeaseBinding(lease.leaseId, leaseGeneration, targetRoomKey)) return { ok: true, ...binding };
      this.notifyLeaseStatus(
        lease,
        targetRoomKey,
        existingRoom.lastState,
        existingRoom.platform,
        existingRoom.lastMessage
      );
      return { ok: true, ...binding };
    }

    const carriedLeases = new Map<string, DanmakuLeaseDescriptor>();
    const prevCanonicalKey =
      existingRoom?.canonicalRoomKey ||
      this.canonicalByRoomKey.get(targetRoomKey) ||
      targetRoomKey;
    if (existingRoom) {
      for (const [id, l] of existingRoom.leases.entries()) {
        carriedLeases.set(id, l);
      }
      this.destroyRoomEntry(existingRoom);
    }
    carriedLeases.set(lease.leaseId, lease);

    const token = ++this.seq;
    const entry: ActiveRoomDanmaku = {
      roomKey: targetRoomKey,
      canonicalRoomKey: prevCanonicalKey,
      platform,
      roomId,
      token,
      ws: null,
      heartbeatTimer: null,
      reconnectTimer: null,
      retries: 0,
      stopped: false,
      lastState: 'connecting',
      lastMessage: '正在连接弹幕...',
      leases: carriedLeases,
    };
    this.rooms.set(targetRoomKey, entry);
    for (const id of carriedLeases.keys()) {
      this.leaseToRoomKey.set(id, targetRoomKey);
    }
    publishBinding?.(binding);
    if (!this.isRoomActive(entry)) return { ok: true, ...binding };
    this.notifyRoomStatus(entry, 'connecting', '正在连接弹幕...');

    try {
      await this.connectEntry(entry);
      return { ok: true, ...binding };
    } catch (err) {
      const msg = err instanceof Error ? err.message : '弹幕连接失败';
      if (!this.isRoomActive(entry)) return { ok: false, error: msg, ...binding };
      recordDiagnostic('warn', 'danmaku', `[${platform}#${roomId}] ${msg}`);
      this.notifyRoomStatus(entry, 'error', msg);
      this.scheduleReconnect(entry);
      return { ok: false, error: msg, ...binding };
    }
  }

  public stopSlot(slotIndex: number): void {
    this.releaseLease(`desktop:slot-${slotIndex}`);
  }

  public stopAll(): void {
    for (const entry of Array.from(this.rooms.values())) {
      for (const lease of entry.leases.values()) {
        this.notifyLeaseStatus(lease, entry.roomKey, 'disconnected', entry.platform);
      }
      this.destroyRoomEntry(entry);
    }
    this.rooms.clear();
    this.leaseToRoomKey.clear();
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.scFlushTimer) {
      clearTimeout(this.scFlushTimer);
      this.scFlushTimer = null;
    }
    this.pendingByLease.clear();
    this.douyuSender.dispose();
    this.pendingScByLease.clear();
    this.roomSuperChats.clear();
    this.canonicalByRoomKey.clear();
    this.canonicalUpgradesWhileHidden.clear();
    for (const id of this.leaseGenerationById.keys()) {
      if (!id.startsWith('pad:')) this.leaseGenerationById.delete(id);
    }
    destroyDouyinSigner();
  }

  public async startSlot(
    slotIndex: number,
    platform: PlatformId,
    roomId: string,
    forceReconnect = false
  ): Promise<{ ok: boolean; error?: string }> {
    const { ok, error } = await this.acquireLease(
      {
        leaseId: `desktop:slot-${slotIndex}`,
        kind: 'desktop',
        slotIndex,
      },
      platform,
      roomId,
      forceReconnect
    );
    return error ? { ok, error } : { ok };
  }

  private scheduleReconnect(entry: ActiveRoomDanmaku): void {
    if (!this.isRoomActive(entry) || entry.leases.size === 0) return;
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    if (entry.scRetryTimer) {
      clearTimeout(entry.scRetryTimer);
      entry.scRetryTimer = null;
    }
    if (entry.retries >= 20) {
      recordDiagnostic(
        'error',
        'danmaku',
        `[${entry.platform}#${entry.roomId}] 弹幕重连达上限，已停止`
      );
      this.notifyRoomStatus(entry, 'error', '弹幕多次重连失败，点击重试');
      return;
    }
    entry.retries += 1;
    const delay = Math.min(30_000, Math.round(3000 * Math.pow(1.6, Math.min(entry.retries - 1, 5))));
    this.notifyRoomStatus(entry, 'reconnecting', `弹幕重连中 (${entry.retries})...`);
    entry.reconnectTimer = setTimeout(() => {
      if (!this.isRoomActive(entry) || entry.leases.size === 0) return;
      void this.connectEntry(entry).catch((err) => {
        const msg = err instanceof Error ? err.message : '重连异常';
        recordDiagnostic(
          'warn',
          'danmaku',
          `[${entry.platform}#${entry.roomId}] 弹幕重连失败：${msg}`
        );
        this.scheduleReconnect(entry);
      });
    }, delay);
  }

  private async connectEntry(entry: ActiveRoomDanmaku): Promise<void> {
    if (entry.heartbeatTimer) {
      clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = null;
    }
    this.safeTerminateWs(entry.ws);
    entry.ws = null;

    switch (entry.platform) {
      case 'douyu':
        await this.connectDouyu(entry);
        break;
      case 'bilibili':
        await this.connectBilibili(entry);
        break;
      case 'huya':
        await this.connectHuya(entry);
        break;
      case 'douyin':
        await this.connectDouyin(entry);
        break;
      case 'xiaohongshu':
        return;
    }
  }

  // ---------------- 1. Douyu STT ----------------
  private async connectDouyu(entry: ActiveRoomDanmaku): Promise<void> {
    const resolved = await resolveDouyuRealRid(entry.roomId);
    const rid = resolved.rid || entry.roomId;
    if (entry.stopped) return;
    this.bindCanonicalRoomKey(entry, 'douyu', rid);

    const native = getNativeCore();
    const useNativeSc = hasNativeSuperChatDecoder(native, true);
    const pack = (str: string) => {
      if (native) return native.encodeDouyuStt(str);
      const body = Buffer.from(`${str}\0`, 'utf-8');
      const head = Buffer.alloc(12);
      head.writeUInt32LE(body.length + 8, 0);
      head.writeUInt32LE(body.length + 8, 4);
      head.writeUInt16LE(689, 8);
      return Buffer.concat([head, body]);
    };

    const ws = new WebSocket('wss://danmuproxy.douyu.com:8506/');
    entry.ws = ws;

    ws.on('open', () => {
      if (!this.isRoomActive(entry, ws)) return;
      entry.retries = 0;
      this.notifyRoomStatus(entry, 'connected');
      recordDiagnostic(
        'info',
        'danmaku',
        `[douyu#${rid}] 弹幕已连接${useNativeSc ? ' · Rust Core' : ''}`
      );
      this.safeSendWs(ws, pack(`type@=loginreq/roomid@=${rid}/`));
      this.safeSendWs(ws, pack(`type@=joingroup/rid@=${rid}/gid@=-9999/`));
      if (entry.heartbeatTimer) clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = setInterval(() => {
        this.safeSendWs(ws, pack('type@=mrkl/'));
      }, 45000);
    });

    ws.on('message', (data) => {
      if (!this.isRoomActive(entry, ws) || !this.shouldDecodeRoom(entry)) {
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (useNativeSc && native?.decodeDouyuFrameV2) {
        const nowMs = Date.now();
        const res = native.decodeDouyuFrameV2(buf);
        this.applyDecodedFrameBatch(entry, {
          messages: res.messages,
          superChats: convertNativeSuperChats(res.superChats, nowMs),
          deletedSuperChatIds: res.deletedSuperChatIds,
          huyaBoardRefreshHint: res.huyaBoardRefreshHint,
        });
        return;
      }
      const batch = decodeDouyuFrameWithSc(buf);
      this.applyDecodedFrameBatch(entry, batch);
    });

    ws.on('close', () => this.scheduleReconnect(entry));
    ws.on('error', () => {});
  }

  // ---------------- 2. Bilibili WBI + Brotli/Zlib ----------------
  private async connectBilibili(entry: ActiveRoomDanmaku): Promise<void> {
    let authCookieHeader = '';
    let authUid = 0;
    let authBuvid3 = '';
    if (this.getSession) {
      try {
        const cookies = await this.getSession().cookies.get({ domain: 'bilibili.com' });
        const allow = new Set(['SESSDATA', 'bili_jct', 'DedeUserID', 'buvid3', 'buvid4', 'b_nut', 'LIVE_BUVID']);
        const dedup = new Map<string, string>();
        for (const c of cookies) {
          if (!allow.has(c.name) || !c.value) continue;
          if (!dedup.has(c.name) || (c.domain || '').startsWith('.')) {
            dedup.set(c.name, c.value);
          }
        }
        if (dedup.size > 0) {
          authCookieHeader = Array.from(dedup.entries())
            .map(([k, v]) => `${k}=${v}`)
            .join('; ');
        }
        const uidVal = dedup.get('DedeUserID');
        if (uidVal && /^\d+$/.test(uidVal)) authUid = Number(uidVal);
        authBuvid3 = dedup.get('buvid3') || '';
      } catch {
        // Fallback to anonymous WBI
      }
    }

    const liveSession = this.getSession?.();
    const biliFetchJson = async (url: string, headers: Record<string, string>) => {
      if (liveSession) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6500);
        try {
          const resp = await liveSession.fetch(url, {
            credentials: 'include',
            signal: controller.signal,
          });
          return await resp.json();
        } catch {
          // Fall back to direct fetch with explicit cookie header
        } finally {
          clearTimeout(timer);
        }
      }
      const resp = await fetchWithTimeout(url, { headers });
      return resp.json();
    };

    const [wbi, roomInfo] = await Promise.all([
      getBiliWbiInfo(),
      biliFetchJson(
        `https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${encodeURIComponent(entry.roomId)}`,
        {
          'User-Agent': DESKTOP_UA,
          Referer: `https://live.bilibili.com/${entry.roomId}`,
          Origin: 'https://live.bilibili.com',
          ...(authCookieHeader ? { Cookie: authCookieHeader } : {}),
        }
      ).catch(() => null) as Promise<{ data?: { room_id?: number } } | null>,
    ]);
    if (entry.stopped) return;

    const effectiveBuvid3 = authBuvid3 || wbi.buvid3;
    const cookieForDanmu = authCookieHeader
      ? authBuvid3
        ? authCookieHeader
        : effectiveBuvid3
          ? `${authCookieHeader}; buvid3=${effectiveBuvid3}`
          : authCookieHeader
      : effectiveBuvid3
        ? `buvid3=${effectiveBuvid3}`
        : '';

    const resolvedRoomId = Number(roomInfo?.data?.room_id);
    const cachedRid = this.biliRealRidCache.get(entry.roomId);
    const realRid =
      Number.isFinite(resolvedRoomId) && resolvedRoomId > 0
        ? resolvedRoomId
        : cachedRid || Number(entry.roomId);
    if (Number.isFinite(resolvedRoomId) && resolvedRoomId > 0) {
      this.biliRealRidCache.set(entry.roomId, resolvedRoomId);
      this.bindCanonicalRoomKey(entry, 'bilibili', String(resolvedRoomId));
    } else if (cachedRid && cachedRid > 0) {
      this.bindCanonicalRoomKey(entry, 'bilibili', String(cachedRid));
    }
    const native = getNativeCore();
    const useNativeSc = hasNativeSuperChatDecoder(native, true);
    const qs = native
      ? native.signBilibiliWbi(
          { id: String(realRid), type: '0' },
          wbi.imgKey,
          wbi.subKey,
          Math.floor(Date.now() / 1000)
        )
      : wbiSignQuery({ id: realRid, type: 0 }, wbi.imgKey, wbi.subKey);
    const dmInfo = (await biliFetchJson(
      `https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?${qs}`,
      {
        'User-Agent': DESKTOP_UA,
        Referer: `https://live.bilibili.com/${realRid}`,
        Origin: 'https://live.bilibili.com',
        ...(cookieForDanmu ? { Cookie: cookieForDanmu } : {}),
      }
    )) as {
      data?: { token?: string; host_list?: Array<{ host: string; wss_port: number }> };
    };
    if (entry.stopped) return;

    const hostObj = dmInfo?.data?.host_list?.[0];
    const wsUrl = hostObj
      ? `wss://${hostObj.host}:${hostObj.wss_port}/sub`
      : 'wss://broadcastlv.chat.bilibili.com:443/sub';
    const token = dmInfo?.data?.token || '';

    const pack = (op: number, body: Buffer) => {
      if (native) return native.encodeBilibiliPacket(op, body);
      const head = Buffer.alloc(16);
      head.writeUInt32BE(16 + body.length, 0);
      head.writeUInt16BE(16, 4);
      head.writeUInt16BE(1, 6);
      head.writeUInt32BE(op, 8);
      head.writeUInt32BE(1, 12);
      return Buffer.concat([head, body]);
    };

    const isEntryActive = () => this.isRoomActive(entry, ws);
    const fetchBiliActiveSuperChats = () => {
      if (!Number.isFinite(realRid) || realRid <= 0) return;
      void biliFetchJson(
        `https://api.live.bilibili.com/av/v1/SuperChat/getMessageList?room_id=${encodeURIComponent(String(realRid))}`,
        {
          'User-Agent': DESKTOP_UA,
          Referer: `https://live.bilibili.com/${realRid}`,
          Origin: 'https://live.bilibili.com',
          ...(cookieForDanmu ? { Cookie: cookieForDanmu } : {}),
        }
      )
        .then((json) => {
          if (!isEntryActive()) return;
          const items = parseBilibiliSuperChatListResponse(json);
          if (items.length > 0) {
            this.applyDecodedSuperChats(entry, items, [], { projectToDanmaku: false });
          }
        })
        .catch(() => {
          // Non-fatal: active SC backfill is best-effort
        });
    };
    entry.refreshSuperChats = fetchBiliActiveSuperChats;

    const ws = new WebSocket(wsUrl, {
      headers: { 'User-Agent': DESKTOP_UA, Origin: 'https://live.bilibili.com' },
    });
    entry.ws = ws;

    ws.on('open', () => {
      if (!isEntryActive()) return;
      entry.retries = 0;
      this.notifyRoomStatus(entry, 'connected');
      recordDiagnostic(
        'info',
        'danmaku',
        `[bilibili#${realRid}] 弹幕已连接（${authUid ? `UID ${authUid}` : '游客模式'}${useNativeSc ? ' · Rust Core' : ''}）`
      );
      const auth = Buffer.from(
        JSON.stringify({
          uid: authUid,
          roomid: realRid,
          protover: 3,
          buvid: effectiveBuvid3,
          platform: 'web',
          type: 2,
          key: token,
        })
      );
      this.safeSendWs(ws, pack(7, auth));
      this.safeSendWs(ws, pack(2, Buffer.alloc(0)));
      if (entry.heartbeatTimer) clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = setInterval(() => {
        this.safeSendWs(ws, pack(2, Buffer.alloc(0)));
      }, 30000);
      fetchBiliActiveSuperChats();
    });

    ws.on('message', (data) => {
      if (!isEntryActive() || !this.shouldDecodeRoom(entry)) return;
      const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (useNativeSc && native?.decodeBilibiliPacketV2) {
        const nowMs = Date.now();
        const res = native.decodeBilibiliPacketV2(rawBuf);
        this.applyDecodedFrameBatch(entry, {
          messages: res.messages,
          superChats: convertNativeSuperChats(res.superChats, nowMs),
          deletedSuperChatIds: res.deletedSuperChatIds,
          huyaBoardRefreshHint: res.huyaBoardRefreshHint,
        });
        return;
      }
      void decodeBilibiliPacketWithSc(rawBuf).then((batch) => {
        if (!isEntryActive() || !this.shouldDecodeRoom(entry)) return;
        this.applyDecodedFrameBatch(entry, batch);
      });
    });
    ws.on('close', () => this.scheduleReconnect(entry));
    ws.on('error', () => {});
  }

  // ---------------- 3. Huya Tars WS ----------------
  private async connectHuya(entry: ActiveRoomDanmaku): Promise<void> {
    let numericRid = entry.roomId;
    if (!/^\d+$/.test(numericRid)) {
      const html = await fetchWithTimeout(
        `https://m.huya.com/${encodeURIComponent(numericRid)}`,
        { headers: { 'User-Agent': MOBILE_UA, Referer: 'https://m.huya.com/' } }
      ).then((r) => r.text());
      const m = html.match(/"lProfileRoom"\s*:\s*(\d+)/) || html.match(/"lp"\s*:\s*(\d+)/);
      if (m?.[1]) numericRid = m[1];
    }
    const profile = (await fetchWithTimeout(
      `https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=${encodeURIComponent(numericRid)}`,
      { headers: { 'User-Agent': MOBILE_UA, Referer: 'https://m.huya.com/' } }
    ).then((r) => r.json())) as {
      data?: { liveData?: { uid?: number | string }; profileInfo?: { uid?: number | string } };
    };
    if (entry.stopped) return;

    const ayyuid = profile?.data?.liveData?.uid || profile?.data?.profileInfo?.uid;
    if (!ayyuid) {
      throw new Error('未获取到虎牙主播 UID');
    }
    this.bindCanonicalRoomKey(entry, 'huya', numericRid);

    const native = getNativeCore();
    const useNativeSc = hasNativeSuperChatDecoder(native);
    const ws = new WebSocket('wss://cdnws.api.huya.com/');
    entry.ws = ws;

    let huyaBoardInFlight = false;
    let huyaBoardQueued = false;
    let huyaBoardQueuedLive = false;
    const fetchHuyaBoardOnce = async (projectLive: boolean): Promise<number> => {
      if (!this.isRoomActive(entry, ws)) return 0;
      const reqFrame = encodeHuyaMessageBoardWupRequest(String(ayyuid));
      const resp = await fetchWithTimeout(
        'https://wup.huya.com',
        {
          method: 'POST',
          headers: {
            'User-Agent': DESKTOP_UA,
            'Content-Type': 'application/octet-stream',
            Origin: 'https://www.huya.com',
            Referer: 'https://www.huya.com/',
          },
          body: new Uint8Array(reqFrame),
        },
        3500
      );
      if (!resp.ok || !this.isRoomActive(entry, ws)) return 0;
      const buf = Buffer.from(await resp.arrayBuffer());
      if (!this.isRoomActive(entry, ws)) return 0;
      const items = decodeHuyaMessageBoardWupResponse(buf);
      if (items.length === 0) return 0;
      const storeBefore = this.roomSuperChats.get(entry.canonicalRoomKey);
      const prevRev = storeBefore?.revision ?? 0;
      this.applyDecodedSuperChats(entry, items, [], { projectToDanmaku: projectLive });
      const storeAfter = this.roomSuperChats.get(entry.canonicalRoomKey);
      return (storeAfter?.revision ?? 0) > prevRev ? items.length : 0;
    };

    const scheduleHuyaSuperChatRefresh = (projectLive: boolean, retryOnEmpty = false): void => {
      if (!this.isRoomActive(entry, ws)) return;
      if (huyaBoardInFlight) {
        huyaBoardQueued = true;
        if (projectLive) huyaBoardQueuedLive = true;
        return;
      }
      huyaBoardInFlight = true;
      void fetchHuyaBoardOnce(projectLive)
        .then((addedOrUpdated) => {
          if (retryOnEmpty && addedOrUpdated === 0 && this.isRoomActive(entry, ws)) {
            if (entry.scRetryTimer) clearTimeout(entry.scRetryTimer);
            entry.scRetryTimer = setTimeout(() => {
              entry.scRetryTimer = null;
              scheduleHuyaSuperChatRefresh(projectLive, false);
            }, 1200);
          }
        })
        .catch(() => {
          // Non-fatal: Huya WUP message board fetch is best-effort
        })
        .finally(() => {
          huyaBoardInFlight = false;
          if (huyaBoardQueued && this.isRoomActive(entry, ws)) {
            const nextLive = huyaBoardQueuedLive;
            huyaBoardQueued = false;
            huyaBoardQueuedLive = false;
            scheduleHuyaSuperChatRefresh(nextLive, false);
          }
        });
    };

    entry.refreshSuperChats = () => scheduleHuyaSuperChatRefresh(false, false);
    entry.onHuyaBoardRefreshHint = () => scheduleHuyaSuperChatRefresh(true, true);

    ws.on('open', () => {
      if (!this.isRoomActive(entry, ws)) return;
      entry.retries = 0;
      this.notifyRoomStatus(entry, 'connected');
      recordDiagnostic(
        'info',
        'danmaku',
        `[huya#${numericRid}] 弹幕已连接${useNativeSc ? ' · Rust Core' : ''}`
      );
      if (native) {
        this.safeSendWs(ws, native.encodeHuyaJoin(String(ayyuid)));
        const hbPayload = native.encodeHuyaHb();
        if (entry.heartbeatTimer) clearInterval(entry.heartbeatTimer);
        entry.heartbeatTimer = setInterval(() => {
          this.safeSendWs(ws, hbPayload);
        }, 55000);
        scheduleHuyaSuperChatRefresh(false, false);
        return;
      }
      const groupReq = Buffer.concat([
        tarsWriteList(0, [tarsWriteString(0, `live:${ayyuid}`), tarsWriteString(0, `chat:${ayyuid}`)]),
        tarsWriteString(1, ''),
      ]);
      this.safeSendWs(ws, Buffer.concat([tarsWriteInt(0, 16), tarsWriteBytes(1, groupReq)]));
      if (entry.heartbeatTimer) clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = setInterval(() => {
        this.safeSendWs(ws, Buffer.concat([tarsWriteInt(0, 1), tarsWriteBytes(1, Buffer.alloc(0))]));
      }, 55000);
      scheduleHuyaSuperChatRefresh(false, false);
    });

    ws.on('message', (data) => {
      if (!this.isRoomActive(entry, ws) || !this.shouldDecodeRoom(entry)) {
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (useNativeSc && native?.decodeHuyaFrameV2) {
        const nowMs = Date.now();
        const res = native.decodeHuyaFrameV2(buf);
        this.applyDecodedFrameBatch(entry, {
          messages: res.messages,
          superChats: convertNativeSuperChats(res.superChats, nowMs),
          deletedSuperChatIds: res.deletedSuperChatIds,
          huyaBoardRefreshHint: res.huyaBoardRefreshHint,
        });
        return;
      }
      void decodeHuyaFrameWithSc(buf).then((batch) => {
        if (!this.isRoomActive(entry, ws) || !this.shouldDecodeRoom(entry)) return;
        this.applyDecodedFrameBatch(entry, batch);
      });
    });

    ws.on('close', () => this.scheduleReconnect(entry));
    ws.on('error', () => {});
  }

  // ---------------- 4. Douyin Signed Protobuf WS ----------------
  private async connectDouyin(entry: ActiveRoomDanmaku): Promise<void> {
    const { ttwid } = await ensureDouyinSdkInfo();
    const ck = ttwid
      ? `${ttwid}; __ac_nonce=0123407cc00a9e438deb4`
      : '__ac_nonce=0123407cc00a9e438deb4';

    const enterUrl =
      'https://live.douyin.com/webcast/room/web/enter/?aid=6383&app_name=douyin_web&live_id=1' +
      '&device_platform=web&language=zh-CN&enter_from=web_live&cookie_enabled=true' +
      '&screen_width=1920&screen_height=1080&browser_language=zh-CN&browser_platform=Win32' +
      `&browser_name=Edge&browser_version=136.0.0.0&web_rid=${encodeURIComponent(entry.roomId)}`;

    const enterText = await fetchWithTimeout(enterUrl, {
      headers: {
        'User-Agent': DESKTOP_UA,
        Referer: `https://live.douyin.com/${entry.roomId}`,
        Cookie: ck,
      },
    }).then((r) => r.text());
    if (entry.stopped) return;
    if (!enterText) throw new Error('抖音弹幕房间信息为空');

    const enterJson = JSON.parse(enterText) as {
      data?: { data?: Array<{ id_str?: string; status?: number }> };
    };
    const room = enterJson?.data?.data?.[0];
    if (!room?.id_str || room.status !== 2) {
      throw new Error('抖音直播间未开播或房间号无效');
    }

    const realRoomId = room.id_str;
    const userUniqueId = String(7319000000000000000n + BigInt(Math.floor(Math.random() * 999999999)));
    const { signature, ttwid: signedTtwid } = await signDouyinWsStub(realRoomId, userUniqueId);
    if (entry.stopped) return;
    if (!signature) throw new Error('抖音弹幕签名生成失败');

    const now = Date.now();
    const wssUrl =
      `wss://webcast5-ws-web-lf.douyin.com/webcast/im/push/v2/?app_name=douyin_web&version_code=180800` +
      `&webcast_sdk_version=1.0.14-beta.0&update_version_code=1.0.14-beta.0&compress=gzip&device_platform=web` +
      `&cookie_enabled=true&screen_width=1920&screen_height=1080&browser_language=zh-CN&browser_platform=Win32` +
      `&browser_name=Mozilla&browser_version=5.0&browser_online=true&tz_name=Asia/Shanghai` +
      `&cursor=t-${now}_r-1_d-1_u-1_fh-7392091211001140287` +
      `&internal_ext=internal_src:dim|wss_push_room_id:${realRoomId}|wss_push_did:${userUniqueId}|first_req_ms:${now}|fetch_time:${now}|seq:1|wss_info:0-${now}-0-0` +
      `&host=https://live.douyin.com&aid=6383&live_id=1&did_rule=3&endpoint=live_pc&support_wrds=1` +
      `&user_unique_id=${userUniqueId}&im_path=/webcast/im/fetch/&identity=audience&need_persist_msg_count=4` +
      `&insert_task_id=&live_reason=&room_id=${realRoomId}&heartbeatDuration=0&signature=${encodeURIComponent(signature)}`;

    const native = getNativeCore();
    const ws = new WebSocket(wssUrl, {
      headers: {
        'User-Agent': DESKTOP_UA,
        Cookie: signedTtwid || ttwid,
        Origin: 'https://live.douyin.com',
      },
    });
    entry.ws = ws;

    ws.on('open', () => {
      if (!this.isRoomActive(entry, ws)) return;
      entry.retries = 0;
      this.notifyRoomStatus(entry, 'connected');
      recordDiagnostic(
        'info',
        'danmaku',
        `[douyin#${entry.roomId}] 弹幕已连接${native ? ' · Rust Core' : ''}`
      );
      const hbFrame = native ? native.encodeDouyinHb() : encodeProtoBytes(7, Buffer.from('hb'));
      if (entry.heartbeatTimer) clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(hbFrame);
          } catch {
            // Ignore
          }
        }
      }, 10000);
    });

    ws.on('message', (data) => {
      if (!this.isRoomActive(entry, ws)) {
        return;
      }
      const decodeMsgs = this.shouldDecodeRoom(entry);
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (native) {
        const res = native.decodeDouyinFrame(buf, decodeMsgs);
        if (res.ackFrame && ws.readyState === WebSocket.OPEN) {
          this.safeSendWs(ws, res.ackFrame);
        }
        if (decodeMsgs) {
          for (let i = 0; i < res.messages.length; i++) {
            const it = res.messages[i];
            this.enqueueRoom(entry, it.user, it.text, it.color);
          }
        }
        return;
      }
      void (async () => {
        try {
          const frameFields = parseProtoFields(buf);
          const logId = frameFields.find((f) => f.fieldNum === 2)?.val ?? 0n;
          const rawPayload = frameFields.find((f) => f.fieldNum === 8)?.buf;
          if (!rawPayload) return;

          let unzipped = rawPayload;
          // Only attempt gunzip when magic header matches gzip (0x1f 0x8b) to avoid wasted decompression errors
          if (rawPayload.length >= 2 && rawPayload[0] === 0x1f && rawPayload[1] === 0x8b) {
            try {
              unzipped = await gunzipAsync(rawPayload);
            } catch {
              // Payload may be uncompressed
            }
            if (!this.isRoomActive(entry, ws)) {
              return;
            }
          }

          const respFields = parseProtoFields(unzipped);
          const internalExt = respFields.find((f) => f.fieldNum === 5)?.buf;
          const needAck = respFields.find((f) => f.fieldNum === 9)?.val;
          if (needAck && needAck !== 0n && internalExt && ws.readyState === WebSocket.OPEN) {
            const ack = Buffer.concat([
              encodeProtoVarint(2, logId),
              encodeProtoBytes(7, Buffer.from('ack')),
              encodeProtoBytes(8, internalExt),
            ]);
            try {
              ws.send(ack);
            } catch {
              // Ignore
            }
          }

          if (!this.shouldDecodeRoom(entry)) return;

          for (const f of respFields) {
            if (f.fieldNum === 1 && f.buf && f.buf.includes(DOUYIN_CHAT_SIG)) {
              const mf = parseProtoFields(f.buf);
              const method = mf.find((x) => x.fieldNum === 1)?.buf?.toString('utf-8') || '';
              const payload = mf.find((x) => x.fieldNum === 2)?.buf;
              if (method === 'WebcastChatMessage' && payload) {
                const cf = parseProtoFields(payload);
                const userBuf = cf.find((x) => x.fieldNum === 2)?.buf;
                const content = cf.find((x) => x.fieldNum === 3)?.buf?.toString('utf-8') || '';
                let nick = '';
                if (userBuf) {
                  nick =
                    parseProtoFields(userBuf).find((x) => x.fieldNum === 3)?.buf?.toString('utf-8') ||
                    '';
                }
                if (content) {
                  this.enqueueRoom(entry, nick, content);
                }
              }
            }
          }
        } catch {
          // Ignore malformed Protobuf frame
        }
      })();
    });

    ws.on('close', () => this.scheduleReconnect(entry));
    ws.on('error', () => {});
  }

  // ==================== Direct Danmaku Sending ====================
  public async sendDanmaku(
    platform: PlatformId,
    roomId: string,
    rawText: string,
    options?: DanmakuSendOptions
  ): Promise<SendDanmakuResult> {
    const text = String(rawText || '').replace(/\s+/g, ' ').trim();
    if (!text) {
      return { ok: false, error: '弹幕内容不能为空' };
    }
    if (!supportsDirectDanmakuSend(platform)) {
      return {
        ok: false,
        unsupportedPlatform: true,
        error: '当前平台可切换到网页模式发弹幕',
      };
    }
    const maxLength = getDirectDanmakuMaxLength(platform);
    if (text.length > maxLength) {
      return { ok: false, error: `单条弹幕长度不能超过 ${maxLength} 字` };
    }

    const liveSession = this.getSession?.();
    if (!liveSession) {
      return { ok: false, error: '会话未就绪，请重试' };
    }

    // 当前会话分区为每个平台保存一份登录态，桌面与所有 Pad 共用它。
    let budget = this.sendBudgets.get(platform);
    if (!budget) {
      budget = { tail: Promise.resolve(), nextSendAt: 0 };
      this.sendBudgets.set(platform, budget);
    }
    const previous = budget.tail;
    let release!: () => void;
    budget.tail = new Promise<void>(resolve => { release = resolve; });
    try {
      await previous;
      if (!isDanmakuSendValid(options)) return DANMAKU_SEND_CANCELLED;
      const waitMs = Math.ceil(budget.nextSendAt - performance.now());
      if (waitMs > 0) await delay(waitMs, undefined, { signal: options?.signal });
      if (!isDanmakuSendValid(options)) return DANMAKU_SEND_CANCELLED;
      try {
        return platform === 'douyu'
          ? await this.douyuSender.send(liveSession, roomId, text, options)
          : await this.sendBilibiliDanmaku(liveSession, roomId, text, options);
      } finally {
        budget.nextSendAt = performance.now() + this.sendMinIntervalMs;
      }
    } catch (error) {
      if (!isDanmakuSendValid(options)) return DANMAKU_SEND_CANCELLED;
      throw error;
    } finally {
      release();
    }
  }

  private async sendBilibiliDanmaku(
    liveSession: Session, roomId: string, text: string, options?: DanmakuSendOptions
  ): Promise<SendDanmakuResult> {
    try {
      const cookies = await withRequestDeadline(
        4500, () => liveSession.cookies.get({ domain: 'bilibili.com' }), options?.signal
      );
      if (!isDanmakuSendValid(options)) return DANMAKU_SEND_CANCELLED;
      const dedup = new Map<string, string>();
      for (const c of cookies) {
        if (!c.name || !c.value) continue;
        if (!dedup.has(c.name) || (c.domain || '').startsWith('.')) {
          dedup.set(c.name, c.value);
        }
      }
      const sessdata = dedup.get('SESSDATA') || '';
      const biliJct = dedup.get('bili_jct') || '';
      if (!sessdata || !biliJct) {
        return {
          ok: false,
          needsLogin: true,
          error: '请先登录 B站账号后再发送弹幕',
        };
      }

      // Resolve real long room_id (short IDs like 6 must be mapped before calling /msg/send)
      let realRid = this.biliRealRidCache.get(roomId) ?? 0;
      if (!realRid) {
        try {
          const infoJson = await withRequestDeadline(4500, async signal => {
            const infoResp = await liveSession.fetch(
              `https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${encodeURIComponent(roomId)}`,
              { credentials: 'include', signal }
            );
            return await infoResp.json() as { data?: { room_id?: number } };
          }, options?.signal);
          if (infoJson?.data?.room_id) {
            realRid = Number(infoJson.data.room_id);
            this.biliRealRidCache.set(roomId, realRid);
          }
        } catch {
          // Fall back to raw roomId if numeric
        }
      }
      if (!realRid) {
        realRid = Number(roomId);
      }
      if (!Number.isFinite(realRid) || realRid <= 0) {
        return { ok: false, error: '无效的 B站房间号' };
      }

      if (!isDanmakuSendValid(options)) return DANMAKU_SEND_CANCELLED;
      const wbi = await getBiliWbiInfo(options?.signal).catch(() => null);
      const sendUrl =
        wbi && wbi.imgKey && wbi.subKey
          ? `https://api.live.bilibili.com/msg/send?${wbiSignQuery(
              { web_location: '444.8' },
              wbi.imgKey,
              wbi.subKey
            )}`
          : 'https://api.live.bilibili.com/msg/send';

      const buildFormData = () => {
        const fd = new FormData();
        fd.append('bubble', '0');
        fd.append('msg', text);
        fd.append('color', '16777215');
        fd.append('mode', '1');
        fd.append('room_type', '0');
        fd.append('jumpfrom', '0');
        fd.append('reply_mid', '0');
        fd.append('reply_attr', '0');
        fd.append('replay_dmid', '');
        fd.append('statistics', JSON.stringify({ appId: 100, platform: 5 }));
        fd.append('reply_type', '0');
        fd.append('reply_uname', '');
        fd.append('data_extend', JSON.stringify({ trackid: '-99998' }));
        fd.append('fontsize', '25');
        fd.append('rnd', String(Math.floor(Date.now() / 1000)));
        fd.append('roomid', String(realRid));
        fd.append('csrf', biliJct);
        fd.append('csrf_token', biliJct);
        return fd;
      };

      if (!isDanmakuSendValid(options)) return DANMAKU_SEND_CANCELLED;
      type BiliSendReply = { code?: number; message?: string; msg?: string };
      const unconfirmed = { ok: false, error: '弹幕发送结果未确认，请稍后查看' };
      let respJson: BiliSendReply;
      let fetchFailedBeforeResponse = false;
      try {
        respJson = await withRequestDeadline(6500, async signal => {
          // Electron 主进程通过 webRequest 添加 Chromium 限制的 Referer 和 Origin。
          const body = buildFormData();
          let response: Response;
          try {
            response = await liveSession.fetch(sendUrl, { method: 'POST', credentials: 'include', signal, body });
          } catch (error) {
            fetchFailedBeforeResponse = !signal.aborted;
            throw error;
          }
          return await response.json() as BiliSendReply;
        }, options?.signal);
      } catch {
        if (!isDanmakuSendValid(options)) return DANMAKU_SEND_CANCELLED;
        if (!fetchFailedBeforeResponse) return unconfirmed;
        if (this.sendMinIntervalMs > 0) {
          await delay(this.sendMinIntervalMs, undefined, { signal: options?.signal });
        }
        if (!isDanmakuSendValid(options)) return DANMAKU_SEND_CANCELLED;
        const cookieHeader = Array.from(dedup.entries())
          .map(([k, v]) => `${k}=${v}`)
          .join('; ');
        try {
          respJson = await fetchJsonWithTimeout<BiliSendReply>(
            sendUrl,
            {
              method: 'POST',
              headers: {
                'User-Agent': DESKTOP_UA,
                Referer: `https://live.bilibili.com/${realRid}`,
                Origin: 'https://live.bilibili.com',
                Cookie: cookieHeader,
              },
              body: buildFormData(),
            },
            6500,
            options?.signal
          );
        } catch {
          return isDanmakuSendValid(options) ? unconfirmed : DANMAKU_SEND_CANCELLED;
        }
      }

      const code = respJson?.code;
      const msg = (respJson?.msg || respJson?.message || '').trim();
      if (code === 0) {
        if (msg === 'f' || msg === 'k' || msg === 'fire') {
          return { ok: false, error: '弹幕包含直播间屏蔽词，未能上屏' };
        }
        if (msg && msg !== 'ok' && msg !== '0') {
          return { ok: false, error: msg };
        }
        recordDiagnostic('info', 'danmaku', `[bilibili#${realRid}] 直连发送弹幕成功`);
        return { ok: true };
      }
      if (code === -101 || code === -111) {
        return { ok: false, needsLogin: true, error: 'B站登录态已过期，请重新扫码登录' };
      }
      const errText = msg || `发送失败 (code=${code ?? 'unknown'})`;
      recordDiagnostic('warn', 'danmaku', `[bilibili#${realRid}] 发送弹幕失败：${errText}`);
      return { ok: false, error: errText };
    } catch (err) {
      if (!isDanmakuSendValid(options)) return DANMAKU_SEND_CANCELLED;
      const errMsg = err instanceof Error ? err.message : '网络异常，发送失败';
      recordDiagnostic('warn', 'danmaku', `[bilibili#${roomId}] 发送弹幕异常：${errMsg}`);
      return { ok: false, error: errMsg };
    }
  }
}
