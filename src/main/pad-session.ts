import { randomBytes } from 'node:crypto';
import type WebSocket from 'ws';
import {
  getDirectDanmakuMaxLength, isLivePlatform, isValidLiveRoomId, PLATFORM_LIST,
  supportsDirectDanmaku, supportsDirectDanmakuSend,
} from '../shared/platforms';
import type {
  ChannelPlatform, DanmakuMessage, DanmakuStatusEvent, DirectStreamRequest, DirectStreamResult,
  LibrarySyncSnapshot, LiveRoomStatus, PadDanmakuEventFrame, PadPlatformAuthSummary, PadSlotPlayRef,
  PadSnapshot, PersistedState, PlatformId, SendDanmakuResult, StreamOptionItem, SuperChatEvent,
  SuperChatSnapshot,
} from '../shared/types';
import type { CastStreamProxy } from './cast-stream-proxy';
import type { DanmakuLeaseBinding, DanmakuLeaseDescriptor, DanmakuManager } from './danmaku-manager';
import { projectPadChannelItem } from './pad-projection';
import { normalizeLiveTarget } from './restricted-http';

export const PAD_MAX_SLOTS = 3;
export const MAX_PAIRED_PADS = 4;
const MAX_ROOM_REFS = 16;
const ROOM_REF_TTL = 2 * 60 * 60 * 1000;
const MAX_GLOBAL_EXTRACTIONS = 6;
const MAX_DEVICE_EXTRACTIONS = 3;
const token = () => randomBytes(24).toString('base64url');

type Frame = Record<string, unknown>;
type Pipeline = { flvMse: boolean; hls: boolean; mseHevc: boolean; mseAv1: boolean };
type Room = { platform: PlatformId; roomId: string; internalRoomUrl?: string };
type RoomRefEntry = Room & { expiresAt: number };
type Target = Room & { playRef: PadSlotPlayRef; title?: string };
type Selection = {
  qualityId?: string;
  lineId?: string;
  disableHevc?: boolean;
  hlsOnly?: boolean;
};
export const padDanmakuLeaseId = (deviceId: string, slotIndex: number) => `pad:${deviceId}:slot-${slotIndex}`;

interface PadSlotRuntime {
  snapshot: PadSnapshot;
  target?: Target;
  selection: Selection;
  slotIntentToken: number;
  ticketIds: string[];
  leaseRoom?: string;
  danmakuBinding?: DanmakuLeaseBinding;
  danmakuStatus?: DanmakuStatusEvent;
  sendValidity?: AbortController;
  pendingRoomSwitch?: number;
  downgrade?: { ownerGen: number; slotIntentToken: number; mediaEpoch: number };
}

interface PadDevice {
  deviceId: string;
  activeOwnerId: string;
  controllerToken: string;
  ownerGen: number;
  activeWs: WebSocket | null;
  welcomed: boolean;
  pingTimer?: NodeJS.Timeout;
  disconnectGraceTimer?: NodeJS.Timeout;
  resumeUntil: number;
  slots: [PadSlotRuntime, PadSlotRuntime, PadSlotRuntime];
  roomRefs: Map<string, RoomRefEntry>;
  pipeline: Pipeline;
  restoreQueue?: Array<{ slotIndex: number; intent: number; command: Frame }>;
  nextDanmakuSendAt?: number;
}

export interface PadSessionOptions {
  streamProxy: Pick<CastStreamProxy, 'registerRootTicketWithId' | 'revokeRootTickets'>;
  resolveStream: (request: DirectStreamRequest & { transportPolicy: 'restricted' }) => Promise<DirectStreamResult>;
  getPersistedState: () => PersistedState;
  getLiveStatuses?: () => Record<string, LiveRoomStatus>;
  getAuthSummary?: () => Promise<PadPlatformAuthSummary>;
  onStatusChanged?: (deviceId: string, connected: boolean) => void;
  // 新租约在此调用返回前发布绑定，连接状态可以紧接着同步投递。
  acquireDanmaku?: (
    deviceId: string, slotIndex: number, platform: PlatformId, roomId: string,
    publishBinding: (binding: DanmakuLeaseBinding) => void
  ) => void;
  releaseDanmaku?: (deviceId: string, slotIndex: number) => void;
  getDanmakuSnapshot?: DanmakuManager['getLeaseSuperChatSnapshot'];
  sendDanmaku?: DanmakuManager['sendDanmaku'];
  sendMinIntervalMs?: number;
  disconnectGraceMs?: number;
  pingIntervalMs?: number;
}

function emptySlot(slotIndex: number, mediaEpoch = 0): PadSlotRuntime {
  return {
    slotIntentToken: 0, ticketIds: [], selection: {},
    snapshot: {
      slotIndex, mediaEpoch, status: 'idle', platform: null, roomId: null,
      loaderType: 'standard', lines: [], qualities: [], danmakuSupported: false,
      danmakuEnabled: false, playbackIntent: 'active',
    },
  };
}

function isFrame(value: unknown): value is Frame {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function isPadSlotIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < PAD_MAX_SLOTS;
}

export function safePadText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    !/:\/\/|%3a%2f%2f|xsec(?:_|%5f)token|[?&][\w.%~-]+=|[\x00-\x1f]/i.test(value);
}

function optionId(value: unknown): value is string {
  return safePadText(value) && /^[\w.:-]{1,96}$/.test(value);
}

function projectOptions(items: StreamOptionItem[]): StreamOptionItem[] {
  return items.filter(({ id }) => optionId(id)).map(({ id, label, active, locked }) => ({
    id, label: safePadText(label) ? label : id, active: !!active, locked: !!locked,
  }));
}

function send(ws: WebSocket | null, payload: unknown) {
  if (ws?.readyState !== 1) return;
  try { ws.send(JSON.stringify(payload)); } catch { /* 由心跳和关闭事件清理 */ }
}

function displace(ws: WebSocket, reason: 'session-replaced' | 'replaced-by-new-tab') {
  send(ws, { type: 'PAD_TAKEN_OVER', reason });
  ws.close(4002, reason);
}

export class PadSessionController {
  private devices = new Map<string, PadDevice>();
  private serverGen = 0;
  private extractions = new Map<string, number>();
  private globalExtractions = 0;
  private statusSeq = 0;
  private authSeq = 0;
  private roomRefPruneTimer?: NodeJS.Timeout;

  constructor(private readonly options: PadSessionOptions) {}

  public activeSlotCount(deviceId: string): number {
    return this.devices.get(deviceId)?.slots.filter(s => s.snapshot.status !== 'idle').length ?? 0;
  }

  // 每条连接只接受一次握手。旧连接即使再次发 HELLO 也无权申请接管。
  public attach(deviceId: string, ws: WebSocket, onHelloAccepted?: () => void) {
    const gen = this.serverGen;
    let ownerId = '';
    let closed = false;
    const helloTimeout = setTimeout(() => ws.close(4000, 'PAD_HELLO timeout'), 10_000);
    helloTimeout.unref();
    const current = () => {
      const dev = this.devices.get(deviceId);
      return !closed && this.serverGen === gen && dev?.activeWs === ws && dev.activeOwnerId === ownerId ? dev : null;
    };
    const close = () => {
      clearTimeout(helloTimeout);
      const dev = current();
      closed = true;
      if (!dev) return;
      clearInterval(dev.pingTimer);
      dev.activeWs = null;
      dev.welcomed = false;
      dev.restoreQueue = undefined;
      dev.ownerGen++;
      this.invalidateOwnerSends(dev);
      const grace = this.options.disconnectGraceMs ?? 15_000;
      dev.resumeUntil = Date.now() + grace;
      dev.disconnectGraceTimer = setTimeout(() => {
        if (this.devices.get(deviceId) !== dev || dev.activeOwnerId !== ownerId || dev.activeWs) return;
        this.revokeDevice(deviceId);
        this.options.onStatusChanged?.(deviceId, false);
      }, grace);
      dev.disconnectGraceTimer.unref();
      this.options.onStatusChanged?.(deviceId, false);
    };
    const message = async (msg: Frame) => {
      if (closed || gen !== this.serverGen || ws.readyState !== 1) return;
      if (ownerId) {
        const dev = current();
        if (dev?.welcomed && msg.type !== 'PAD_HELLO') await this.command(dev, msg);
        return;
      }
      clearTimeout(helloTimeout);
      ownerId = token();
      const { mode, restoreSlots } = msg;
      if (msg.type !== 'PAD_HELLO' || (mode !== 'connect' && mode !== 'takeover' && mode !== 'resume')) {
        ws.close(4000, 'Invalid PAD_HELLO');
        return;
      }

      let dev = this.devices.get(deviceId);
      if (dev && !dev.activeWs && dev.resumeUntil <= Date.now()) {
        this.revokeDevice(deviceId);
        dev = undefined;
      }
      if (mode === 'resume' && (!dev || dev.activeWs || dev.controllerToken !== msg.controllerToken)) {
        displace(ws, 'session-replaced');
        return;
      }
      const restore = this.activeSlotCount(deviceId) === 0 ? restoreSlots ?? [] : [];
      if (!Array.isArray(restore) || restore.length > PAD_MAX_SLOTS ||
          !restore.every(item => isFrame(item) && isPadSlotIndex(item.slotIndex)) ||
          new Set(restore.map(item => item.slotIndex)).size !== restore.length) {
        ws.close(4000, 'Invalid restoreSlots');
        return;
      }

      const caps = isFrame(msg.codecs) ? msg.codecs : msg;
      const pipeline = {
        flvMse: caps.flvMse === true, hls: caps.hlsJs === true || caps.nativeHls === true,
        mseHevc: caps.mseHevc === true, mseAv1: caps.mseAv1 === true,
      };
      dev ??= {
        deviceId, activeOwnerId: '', controllerToken: '', ownerGen: 0, activeWs: null,
        welcomed: false, resumeUntil: 0, pipeline, roomRefs: new Map(),
        slots: [emptySlot(0), emptySlot(1), emptySlot(2)],
      };
      clearInterval(dev.pingTimer);
      clearTimeout(dev.disconnectGraceTimer);
      const previous = dev.activeWs;
      dev.activeOwnerId = ownerId;
      dev.ownerGen++;
      if (mode !== 'resume') dev.controllerToken = token();
      dev.activeWs = ws;
      dev.pipeline = pipeline;
      dev.restoreQueue = undefined;
      dev.welcomed = false;
      this.invalidateOwnerSends(dev);
      this.devices.set(deviceId, dev);
      onHelloAccepted?.();
      if (previous) displace(previous, 'replaced-by-new-tab');

      let alive = true;
      ws.on('pong', () => { if (current()) alive = true; });
      dev.pingTimer = setInterval(() => {
        if (!current()) return;
        if (alive && ws.readyState === 1) {
          alive = false;
          try { ws.ping(); return; } catch { /* 进入断线宽限期 */ }
        }
        close();
        ws.terminate();
      }, this.options.pingIntervalMs ?? 10_000);
      dev.pingTimer.unref();
      this.options.onStatusChanged?.(deviceId, true);

      const authVersion = this.authSeq;
      const authSummary = await this.authSummary();
      if (!current()) return;
      dev.welcomed = true;
      const state = this.options.getPersistedState();
      const library = this.projectLibrary({
        channels: state.channels, customGroups: state.settings.customGroups ?? [],
        hiddenDefaultGroups: state.settings.hiddenDefaultGroups ?? [],
        libraryRevision: state.libraryRevision ?? 0, revision: state.revision ?? 0,
      });
      send(ws, {
        type: 'PAD_WELCOME', deviceId, controllerToken: dev.controllerToken, ...library,
        statusSeq: this.statusSeq, liveStatuses: this.projectStatuses(), authSummary,
        slots: dev.slots.map(s => s.snapshot),
      });
      for (const slot of dev.slots) {
        if (!slot.danmakuBinding) continue;
        const { slotIndex } = slot.snapshot;
        const { leaseGeneration, deliveryRoomKey } = slot.danmakuBinding;
        if (slot.danmakuStatus) this.emitDanmakuFrame(dev, {
          type: 'PAD_DANMAKU_STATUS', slotIndex, leaseGeneration, deliveryRoomKey, status: slot.danmakuStatus,
        });
        const { snapshot } = this.getSuperChatSnapshot(deviceId, slotIndex);
        if (!snapshot) continue;
        const { roomKey, platform, revision } = snapshot;
        this.emitDanmakuFrame(dev, {
          type: 'PAD_SUPERCHAT_EVENT', slotIndex, leaseGeneration, deliveryRoomKey,
          event: { slotIndex, leaseGeneration, deliveryRoomKey, platform, roomKey, revision, resyncRequired: true },
        });
      }
      if (authVersion !== this.authSeq) void this.notifyAuthStatusChanged();
      dev.restoreQueue = restore.map((item: Frame & { slotIndex: number }) => ({
        slotIndex: item.slotIndex, intent: dev.slots[item.slotIndex].slotIntentToken,
        command: { ...item, type: 'PAD_OPEN_SLOT' },
      }));
      await this.drainRestoreQueue(dev);
    };
    return { message, close };
  }

  private async drainRestoreQueue(dev: PadDevice) {
    const queue = dev.restoreQueue;
    if (!queue || this.devices.get(dev.deviceId) !== dev || !dev.welcomed || dev.activeWs?.readyState !== 1) return;
    const jobs: Promise<void>[] = [];
    while (queue.length && (this.extractions.get(dev.deviceId) ?? 0) < MAX_DEVICE_EXTRACTIONS &&
           this.globalExtractions < MAX_GLOBAL_EXTRACTIONS) {
      const item = queue.shift()!;
      const slot = dev.slots[item.slotIndex];
      if (slot.snapshot.status === 'idle' && slot.slotIntentToken === item.intent) {
        jobs.push(this.command(dev, item.command));
      }
    }
    if (!queue.length) dev.restoreQueue = undefined;
    await Promise.all(jobs);
  }

  private async authSummary(): Promise<PadPlatformAuthSummary> {
    const auth = await this.options.getAuthSummary?.().catch(() => undefined);
    return Object.fromEntries(PLATFORM_LIST.map(({ id }) => {
      const item = auth?.[id];
      return [id, {
        loggedIn: !!item?.loggedIn, danmakuReady: !!item?.danmakuReady,
        revision: Number.isSafeInteger(item?.revision) ? item?.revision : 0,
      }];
    })) as PadPlatformAuthSummary;
  }

  public async notifyAuthStatusChanged() {
    const seq = ++this.authSeq;
    if (!this.devices.size) return;
    const authSummary = await this.authSummary();
    if (seq === this.authSeq) this.broadcast({ type: 'PAD_AUTH_SYNC', authSummary });
  }

  private projectLibrary(snapshot: LibrarySyncSnapshot) {
    const statuses = this.options.getLiveStatuses?.() ?? {};
    return {
      libraryRevision: snapshot.libraryRevision, revision: snapshot.revision,
      channels: snapshot.channels.flatMap(c => projectPadChannelItem(c, statuses[c.id]) ?? []),
      customGroups: snapshot.customGroups.filter(safePadText),
      hiddenDefaultGroups: snapshot.hiddenDefaultGroups.filter(safePadText),
    };
  }

  private projectStatuses() {
    const statuses = this.options.getLiveStatuses?.() ?? {};
    const result: Record<string, LiveRoomStatus> = Object.create(null);
    for (const channel of this.options.getPersistedState().channels) {
      const status = statuses[channel.id];
      const item = status && projectPadChannelItem(channel, status);
      if (item) result[item.id] = { status: item.liveStatus, title: item.liveTitle, checkedAt: status.checkedAt };
    }
    return result;
  }

  private broadcast(payload: unknown) {
    for (const dev of this.devices.values()) if (dev.welcomed) send(dev.activeWs, payload);
  }

  public notifyLiveStatusesUpdated(statusSeq: number) {
    this.statusSeq = statusSeq;
    if (this.devices.size) this.broadcast({ type: 'PAD_LIVE_STATUSES', statusSeq, statuses: this.projectStatuses() });
  }

  public notifyLibrarySynced(snapshot: LibrarySyncSnapshot) {
    if (!this.devices.size) return;
    const ids = new Set(snapshot.channels.map(c => c.id));
    for (const dev of this.devices.values()) {
      for (const slot of dev.slots) {
        const { target, snapshot: view } = slot;
        if (!target || !view.channelId || ids.has(view.channelId)) continue;
        const roomId = view.roomId ?? target.roomId;
        const roomRef = token();
        this.pruneRefs(dev);
        if (dev.roomRefs.size >= MAX_ROOM_REFS) dev.roomRefs.delete(dev.roomRefs.keys().next().value!);
        const { platform, internalRoomUrl } = target;
        dev.roomRefs.set(roomRef, { platform, roomId, internalRoomUrl, expiresAt: Date.now() + ROOM_REF_TTL });
        const playRef: PadSlotPlayRef = { kind: 'room', platform, roomId, roomRef };
        slot.target = { platform, roomId, playRef, title: target.title };
        if (slot.leaseRoom) slot.leaseRoom = `${platform}:${roomId.toLowerCase()}`;
        slot.snapshot = { ...view, channelId: undefined, playRef };
        this.emitSlot(dev, slot);
      }
    }
    this.scheduleRoomRefPrune();
    this.broadcast({ type: 'PAD_LIBRARY_SYNC', ...this.projectLibrary(snapshot) });
  }

  private pruneRefs(dev: PadDevice) {
    for (const [key, ref] of dev.roomRefs) if (ref.expiresAt <= Date.now()) dev.roomRefs.delete(key);
  }

  private scheduleRoomRefPrune() {
    clearTimeout(this.roomRefPruneTimer);
    let nextExpiry = Infinity;
    for (const dev of this.devices.values()) {
      this.pruneRefs(dev);
      for (const ref of dev.roomRefs.values()) nextExpiry = Math.min(nextExpiry, ref.expiresAt);
    }
    this.roomRefPruneTimer = Number.isFinite(nextExpiry)
      ? setTimeout(() => this.scheduleRoomRefPrune(), Math.max(0, nextExpiry - Date.now()))
      : undefined;
    this.roomRefPruneTimer?.unref();
  }

  private channelTarget(channelId: unknown): Target | undefined {
    const c = this.options.getPersistedState().channels.find(ch => ch.id === channelId);
    const item = c && projectPadChannelItem(c);
    if (!c || !item) return;
    return {
      platform: item.platform, roomId: item.roomId, internalRoomUrl: c.url,
      title: item.name, playRef: { kind: 'channel', channelId: item.id },
    };
  }

  private target(dev: PadDevice, ref: unknown): Target | undefined {
    if (!isFrame(ref)) return;
    if (ref.kind === 'channel') return this.channelTarget(ref.channelId);
    if (ref.kind !== 'room' || !isLivePlatform(ref.platform as ChannelPlatform) || typeof ref.roomId !== 'string') return;
    const room = normalizeLiveTarget(ref.platform as PlatformId, ref.roomId);
    if (!room || !isValidLiveRoomId(room.platform, room.roomId)) return;
    if (ref.roomRef === undefined) return { ...room, playRef: { kind: 'room', ...room } };
    this.pruneRefs(dev);
    const entry = typeof ref.roomRef === 'string' && dev.roomRefs.get(ref.roomRef);
    if (!entry || entry.platform !== room.platform || entry.roomId !== room.roomId) return;
    return {
      ...room, internalRoomUrl: entry.internalRoomUrl,
      playRef: { kind: 'room', ...room, roomRef: ref.roomRef as string },
    };
  }

  private emitSlot(dev: PadDevice, slot: PadSlotRuntime) {
    if (dev.welcomed) send(dev.activeWs, {
      type: 'PAD_SLOT_STREAM', slotIndex: slot.snapshot.slotIndex,
      mediaEpoch: slot.snapshot.mediaEpoch, stream: slot.snapshot,
    });
  }

  private emitDanmakuFrame(dev: PadDevice, frame: PadDanmakuEventFrame) {
    if (dev.welcomed) send(dev.activeWs, frame);
  }

  private getDanmakuRecipient(lease: DanmakuLeaseDescriptor, leaseGeneration: number, deliveryRoomKey: string) {
    if (lease.kind !== 'cast' || !lease.receiverId || !isPadSlotIndex(lease.slotIndex) ||
        lease.leaseId !== padDanmakuLeaseId(lease.receiverId, lease.slotIndex)) return;
    const dev = this.devices.get(lease.receiverId);
    if (!dev) return;
    const slot = dev.slots[lease.slotIndex];
    const binding = slot.danmakuBinding;
    if (binding?.leaseGeneration !== leaseGeneration || binding.deliveryRoomKey !== deliveryRoomKey) return;
    return { dev, slot };
  }

  public handleDanmakuBatch(
    lease: DanmakuLeaseDescriptor, leaseGeneration: number, deliveryRoomKey: string, batch: DanmakuMessage[]
  ) {
    const recipient = this.getDanmakuRecipient(lease, leaseGeneration, deliveryRoomKey);
    const { platform, roomId } = recipient?.slot.snapshot ?? {};
    if (!recipient || !platform || !roomId) return;
    this.emitDanmakuFrame(recipient.dev, {
      type: 'PAD_DANMAKU_BATCH', slotIndex: lease.slotIndex, leaseGeneration, deliveryRoomKey,
      platform, roomId, batch,
    });
  }

  public handleDanmakuStatus(
    lease: DanmakuLeaseDescriptor, leaseGeneration: number, deliveryRoomKey: string, status: DanmakuStatusEvent
  ) {
    const recipient = this.getDanmakuRecipient(lease, leaseGeneration, deliveryRoomKey);
    if (!recipient) return;
    recipient.slot.danmakuStatus = status;
    this.emitDanmakuFrame(recipient.dev, {
      type: 'PAD_DANMAKU_STATUS', slotIndex: lease.slotIndex, leaseGeneration, deliveryRoomKey, status,
    });
  }

  public handleSuperChatEvent(
    lease: DanmakuLeaseDescriptor, leaseGeneration: number, deliveryRoomKey: string, event: SuperChatEvent
  ) {
    const recipient = this.getDanmakuRecipient(lease, leaseGeneration, deliveryRoomKey);
    if (recipient) this.emitDanmakuFrame(recipient.dev, {
      type: 'PAD_SUPERCHAT_EVENT', slotIndex: lease.slotIndex, leaseGeneration, deliveryRoomKey, event,
    });
  }

  public getSuperChatSnapshot(
    deviceId: string, slotIndex: number, leaseGen?: string, roomKey?: string
  ): { snapshot: SuperChatSnapshot | null; stale?: true } {
    const binding = this.devices.get(deviceId)?.slots[slotIndex]?.danmakuBinding;
    if ((leaseGen !== undefined && (!binding || String(binding.leaseGeneration) !== leaseGen)) ||
        (roomKey !== undefined && binding?.deliveryRoomKey !== roomKey)) {
      return { stale: true, snapshot: null };
    }
    if (!binding) return { snapshot: null };
    const snapshot = this.options.getDanmakuSnapshot?.(padDanmakuLeaseId(deviceId, slotIndex));
    if (snapshot?.slotIndex !== slotIndex || snapshot.leaseGeneration !== binding.leaseGeneration ||
        snapshot.deliveryRoomKey !== binding.deliveryRoomKey) {
      return { stale: true, snapshot: null };
    }
    return { snapshot };
  }

  private syncLease(dev: PadDevice, slot: PadSlotRuntime) {
    const view = slot.snapshot;
    const { platform, roomId, slotIndex } = view;
    // 换票时解析器可能补全规范房号，租约仍跟随同一个播放目标。
    const key = view.status === 'live' && view.danmakuEnabled && view.danmakuSupported && platform && roomId
      ? `${platform}:${(slot.target?.roomId ?? roomId).toLowerCase()}` : undefined;
    if (slot.leaseRoom !== key) {
      this.releaseSlotLease(dev, slot);
      slot.leaseRoom = key;
      if (key && platform && roomId) {
        this.options.acquireDanmaku?.(dev.deviceId, slotIndex, platform, roomId, binding => {
          if (slot.snapshot !== view || slot.leaseRoom !== key || this.devices.get(dev.deviceId) !== dev) return;
          slot.danmakuBinding = binding;
          view.danmakuLeaseGeneration = binding.leaseGeneration;
          view.danmakuDeliveryRoomKey = binding.deliveryRoomKey;
          this.emitSlot(dev, slot);
        });
        if (slot.danmakuBinding) return;
      }
    }
    view.danmakuLeaseGeneration = slot.danmakuBinding?.leaseGeneration;
    view.danmakuDeliveryRoomKey = slot.danmakuBinding?.deliveryRoomKey;
    this.emitSlot(dev, slot);
  }

  private releaseSlotLease(dev: PadDevice, slot: PadSlotRuntime) {
    // 释放时管理器会同步发送终止状态，旧绑定需要保留到回调返回。
    if (slot.leaseRoom) this.options.releaseDanmaku?.(dev.deviceId, slot.snapshot.slotIndex);
    slot.leaseRoom = undefined;
    slot.danmakuBinding = undefined;
    slot.danmakuStatus = undefined;
  }

  private invalidateSlotSends(slot: PadSlotRuntime) {
    slot.sendValidity?.abort();
    slot.sendValidity = undefined;
  }

  private invalidateOwnerSends(dev: PadDevice) {
    for (const slot of dev.slots) {
      slot.pendingRoomSwitch = undefined;
      this.invalidateSlotSends(slot);
    }
  }

  private revokeMedia(slot: PadSlotRuntime) {
    this.options.streamProxy.revokeRootTickets(slot.ticketIds);
    slot.ticketIds = [];
  }

  private clearSlot(dev: PadDevice, slot: PadSlotRuntime) {
    this.invalidateSlotSends(slot);
    slot.pendingRoomSwitch = undefined;
    this.releaseSlotLease(dev, slot);
    this.revokeMedia(slot);
    slot.slotIntentToken++;
    slot.target = undefined;
    slot.selection = {};
    slot.snapshot = emptySlot(slot.snapshot.slotIndex, slot.snapshot.mediaEpoch + 1).snapshot;
    slot.downgrade = undefined;
    this.emitSlot(dev, slot);
  }

  public revokeDevice(deviceId: string) {
    const dev = this.devices.get(deviceId);
    if (!dev) return;
    this.devices.delete(deviceId);
    clearInterval(dev.pingTimer);
    clearTimeout(dev.disconnectGraceTimer);
    dev.ownerGen++;
    dev.activeWs = null;
    for (const slot of dev.slots) this.clearSlot(dev, slot);
    dev.roomRefs.clear();
    this.scheduleRoomRefPrune();
  }

  public shutdown() {
    this.serverGen++;
    this.authSeq++;
    for (const id of this.devices.keys()) this.revokeDevice(id);
  }

  private async command(dev: PadDevice, msg: Frame) {
    const { activeWs: ws, activeOwnerId, ownerGen, deviceId } = dev;
    const serverGen = this.serverGen;
    const currentOwner = () => this.serverGen === serverGen && this.devices.get(deviceId) === dev &&
      dev.ownerGen === ownerGen && dev.activeOwnerId === activeOwnerId && dev.activeWs === ws && ws?.readyState === 1;
    const ackResult = ({ ok, error, needsLogin }: SendDanmakuResult) => {
      if (!currentOwner()) return;
      const cmdId = safePadText(msg.cmdId) ? msg.cmdId : undefined;
      send(ws, { type: 'PAD_ACK', cmdId, ok, ...(error ? { error } : {}), ...(needsLogin ? { needsLogin: true } : {}) });
    };
    const ack = (error?: string) => ackResult({ ok: !error, error });
    const { slotIndex, type } = msg;
    if (!isPadSlotIndex(slotIndex)) return ack('无效的画面编号');
    const slot = dev.slots[slotIndex];
    const view = slot.snapshot;
    if (type === 'PAD_CLOSE_SLOT') {
      this.clearSlot(dev, slot);
      this.options.onStatusChanged?.(deviceId, true);
      return ack();
    }

    let target: Target | undefined;
    let selection: Selection;
    const opening = type === 'PAD_OPEN_SLOT';
    const downgradeRequested = type === 'PAD_RECONNECT_SLOT' &&
      (msg.reason === 'hevc-decode-error' || msg.reason === 'prefer-hls');
    if (opening) {
      target = this.target(dev, msg.playRef);
      if (!target) {
        return ack(isFrame(msg.playRef) && msg.playRef.roomRef !== undefined
          ? '临时房间已失效，请重新选择或粘贴链接' : '频道已删除或直播间无效');
      }
      const { preferredLineId, preferredQualityId, danmakuEnabled } = msg;
      if ((preferredLineId !== undefined && !optionId(preferredLineId)) ||
          (preferredQualityId !== undefined && !optionId(preferredQualityId)) ||
          (danmakuEnabled !== undefined && typeof danmakuEnabled !== 'boolean')) return ack('无效的播放参数');
      selection = { lineId: preferredLineId, qualityId: preferredQualityId };
    } else {
      if (!slot.target || (msg.expectedEpoch !== view.mediaEpoch &&
          !(type === 'PAD_SET_DANMAKU' && msg.expectedEpoch === undefined))) return ack('画面已变更');
      if (type === 'PAD_SET_DANMAKU') {
        if (typeof msg.enabled !== 'boolean') return ack('无效的弹幕设置');
        view.danmakuEnabled = msg.enabled;
        this.syncLease(dev, slot);
        return ack();
      }
      if (type === 'PAD_SET_PLAYBACK_INTENT' && msg.mode === 'suspended') {
        slot.slotIntentToken++;
        slot.pendingRoomSwitch = undefined;
        this.invalidateSlotSends(slot);
        this.revokeMedia(slot);
        slot.snapshot = {
          ...view, playbackIntent: 'suspended',
          flvProxyUrl: undefined, flvFallbackProxyUrl: undefined, hlsProxyUrl: undefined,
        };
        this.emitSlot(dev, slot);
        return ack();
      }
      if (type !== 'PAD_SET_PLAYBACK_INTENT' && view.playbackIntent !== 'active') return ack('画面已暂停');
      selection = { ...slot.selection };
      switch (type) {
        case 'PAD_SEND_DANMAKU': {
          const { platform, roomId, mediaEpoch: expectedEpoch } = view;
          if (view.status !== 'live' || !platform || !roomId) return ack('画面未在直播');
          if (slot.pendingRoomSwitch !== undefined) return ack('画面已变更');
          if (!supportsDirectDanmakuSend(platform)) return ack('当前平台不支持直连发送弹幕');
          const { sendDanmaku } = this.options;
          if (!sendDanmaku) return ack('弹幕发送通道待 Wave 3 启用');
          const text = typeof msg.text === 'string' ? msg.text.replace(/\s+/g, ' ').trim() : '';
          if (!text) return ack('弹幕内容不能为空');
          const maxLength = getDirectDanmakuMaxLength(platform);
          if (text.length > maxLength) return ack(`单条弹幕长度不能超过 ${maxLength} 字`);
          const now = Date.now();
          if (now < (dev.nextDanmakuSendAt ?? 0)) return ack('发送过于频繁，请稍候');
          dev.nextDanmakuSendAt = now + (this.options.sendMinIntervalMs ?? 1200);
          const { signal } = slot.sendValidity ??= new AbortController();
          const isStillValid = () => currentOwner() && slot.snapshot.status === 'live' &&
            slot.snapshot.playbackIntent === 'active' && slot.pendingRoomSwitch === undefined &&
            slot.snapshot.mediaEpoch === expectedEpoch && slot.snapshot.platform === platform &&
            slot.snapshot.roomId === roomId;
          return ackResult(await sendDanmaku(platform, roomId, text, { isStillValid, signal }));
        }
        case 'PAD_SET_PLAYBACK_INTENT':
          if (msg.mode !== 'active') return ack('无效的播放意图');
          break;
        case 'PAD_SELECT_QUALITY':
          if (!optionId(msg.qualityId)) return ack('无效的清晰度');
          selection.qualityId = msg.qualityId;
          break;
        case 'PAD_SELECT_LINE':
          if (!optionId(msg.lineId)) return ack('无效的线路');
          selection.lineId = msg.lineId;
          selection.hlsOnly = false;
          break;
        case 'PAD_RECONNECT_SLOT': {
          if (!safePadText(msg.reason)) return ack('无效的重连原因');
          if (downgradeRequested) {
            const previous = slot.downgrade;
            if (previous?.ownerGen === ownerGen && previous.mediaEpoch === view.mediaEpoch) {
              return ack('当前画面已请求降级');
            }
            if (msg.reason === 'hevc-decode-error') selection.disableHevc = true;
            else {
              if (!dev.pipeline.hls) return ack('当前浏览器不支持 HLS 播放');
              const hlsLine = view.lines.find(line => line.id === 'hls' || line.id === 'hls-backup');
              // 有独立 HLS 线路时由提取器选线，保留 FLV 备选。共用线路的平台才需要按容器降级。
              selection.hlsOnly = !hlsLine;
              if (hlsLine) selection.lineId = hlsLine.id;
            }
          } else if (view.lines.length > 1) {
            const index = view.lines.findIndex(l => selection.lineId ? l.id === selection.lineId : l.active);
            selection.lineId = view.lines[(Math.max(index, 0) + 1) % view.lines.length].id;
          }
          break;
        }
        default: return ack('无效的平板指令');
      }
      target = this.target(dev, slot.target.playRef);
      if (!target) return ack('频道已删除或临时房间已失效，请重新选择或粘贴链接');
    }

    const count = this.extractions.get(deviceId) ?? 0;
    if (count >= MAX_DEVICE_EXTRACTIONS || this.globalExtractions >= MAX_GLOBAL_EXTRACTIONS) {
      return ack('正在解析的画面过多，请稍后重试');
    }
    const intent = ++slot.slotIntentToken;
    const switchingRoom = slot.target && (target.platform !== slot.target.platform || target.roomId !== slot.target.roomId);
    slot.pendingRoomSwitch = switchingRoom ? intent : undefined;
    if (switchingRoom) this.invalidateSlotSends(slot);
    const downgrade = downgradeRequested ? { ownerGen, slotIntentToken: intent, mediaEpoch: view.mediaEpoch } : undefined;
    if (downgrade) slot.downgrade = downgrade;
    const current = () => currentOwner() && intent === slot.slotIntentToken;
    const { platform, roomId, internalRoomUrl, playRef } = target;
    const { pipeline } = dev;
    const negotiateFlv = pipeline.flvMse && !(pipeline.hls && selection.hlsOnly);
    const hevcFlv = negotiateFlv && pipeline.mseHevc && !selection.disableHevc;
    const av1Flv = negotiateFlv && pipeline.mseAv1;
    this.globalExtractions++;
    this.extractions.set(deviceId, count + 1);
    try {
      let result: DirectStreamResult | undefined;
      try {
        result = await this.options.resolveStream({
          platform, roomId, roomUrl: platform === 'xiaohongshu' ? internalRoomUrl : undefined,
          qualityId: selection.qualityId, lineId: selection.lineId,
          autoHighestQuality: this.options.getPersistedState().settings.autoHighestQuality,
          transportPolicy: 'restricted', enforcePublicStreamProbe: true,
          supportedContainers: { flv: negotiateFlv, hls: pipeline.hls },
          supportsHevc: hevcFlv, supportedCodecs: { hevcFlv, av1Flv },
        });
      } catch { /* 解析器报错可能包含带签名的上游地址，统一返回固定文案 */ }
      if (!current()) return;
      const latest = this.target(dev, playRef);
      if (!latest || latest.platform !== platform || latest.roomId !== roomId || latest.internalRoomUrl !== internalRoomUrl) {
        return ack('直播目标已变更，请重新选择');
      }

      const mediaEpoch = view.mediaEpoch + 1;
      const canonical = result?.canonicalRoomId;
      const next: PadSnapshot = {
        slotIndex, mediaEpoch, platform, playRef, playbackIntent: 'active',
        roomId: isValidLiveRoomId(platform, canonical) && normalizeLiveTarget(platform, canonical) ? canonical : roomId,
        channelId: playRef.kind === 'channel' ? playRef.channelId : undefined,
        title: safePadText(result?.title) ? result.title : latest.title,
        danmakuEnabled: opening ? msg.danmakuEnabled !== false : view.danmakuEnabled,
        danmakuSupported: supportsDirectDanmaku(platform),
        status: 'live', loaderType: 'standard',
        qualities: projectOptions(result?.qualities ?? []), lines: projectOptions(result?.lines ?? []),
      };
      const ids: string[] = [];
      let flvCodec = result?.flvCodec;
      const mint = (kind: 'flv' | 'hls-manifest', targetUrl: string) => {
        if (!current()) throw new Error('已失效');
        const { ticketId, proxyUrl } = this.options.streamProxy.registerRootTicketWithId({
          kind, receiverId: deviceId, slotIndex, epoch: mediaEpoch, targetUrl, referer: result!.referer,
        });
        ids.push(ticketId);
        return proxyUrl;
      };
      if (result?.status !== 'live' || !result.ok) {
        next.status = result?.status === 'offline' ? 'offline' : 'error';
        next.error = next.status === 'offline' ? '主播暂未开播' : '直播流解析失败，请稍后重试';
      } else {
        const hls = pipeline.hls && result.hlsUrl;
        const flv = negotiateFlv;
        const canPlayFlvCodec = flvCodec === 'hevc' ? hevcFlv : flvCodec === 'av1' ? av1Flv : true;
        try {
          if (flv && result.flvUrl && canPlayFlvCodec) next.flvProxyUrl = mint('flv', result.flvUrl);
          if (flv && result.flvFallbackUrl) {
            const fallback = mint('flv', result.flvFallbackUrl);
            if (!next.flvProxyUrl && !hls) {
              next.flvProxyUrl = fallback;
              flvCodec = 'avc';
            }
            else next.flvFallbackProxyUrl = fallback;
            if (optionId(result.flvFallbackQualityId)) next.flvFallbackQualityId = result.flvFallbackQualityId;
          }
          if (hls) next.hlsProxyUrl = mint('hls-manifest', hls);
        } catch {
          this.options.streamProxy.revokeRootTickets(ids);
          if (!current()) return;
          ids.length = 0;
          delete next.flvProxyUrl;
          delete next.flvFallbackProxyUrl;
          delete next.hlsProxyUrl;
          next.error = '流地址安全校验未通过';
        }
        if (!ids.length) {
          next.status = 'error';
          next.error ??= !pipeline.flvMse && (result.flvUrl || result.flvFallbackUrl)
            ? '当前浏览器不支持 FLV 播放，且没有可用的 HLS 流' : '当前浏览器没有兼容的直播流';
        } else {
          next.container = next.flvProxyUrl ? 'flv' : 'hls';
          next.codec = next.container === 'flv' ? flvCodec : result.hlsCodec;
          if (platform === 'huya' && next.container === 'flv' && next.codec === 'hevc') {
            next.loaderType = 'huya-annexb-hevc';
          }
        }
      }
      if (!current()) {
        this.options.streamProxy.revokeRootTickets(ids);
        return;
      }
      if (next.status === 'error' && !opening && slot.ticketIds.length && view.status === 'live') {
        this.options.streamProxy.revokeRootTickets(ids);
        return ack(next.error);
      }
      this.revokeMedia(slot);
      slot.ticketIds = ids;
      // 临时房间的签名地址只存于设备引用表，播放中的槽位只保留引用。
      slot.target = playRef.kind === 'room'
        ? { platform, roomId, playRef, title: latest.title }
        : latest;
      slot.selection = selection;
      this.invalidateSlotSends(slot);
      slot.snapshot = next;
      slot.downgrade = undefined;
      if (!current()) return;
      this.syncLease(dev, slot);
      if (!current()) return;
      this.options.onStatusChanged?.(deviceId, true);
      ack(next.error);
    } finally {
      if (slot.pendingRoomSwitch === intent) slot.pendingRoomSwitch = undefined;
      if (downgrade && !currentOwner() && slot.downgrade?.slotIntentToken === intent) slot.downgrade = undefined;
      this.globalExtractions--;
      const remaining = this.extractions.get(deviceId)! - 1;
      if (remaining) this.extractions.set(deviceId, remaining);
      else this.extractions.delete(deviceId);
      for (const pad of this.devices.values()) {
        if (!pad.restoreQueue) continue;
        const { activeWs, ownerGen } = pad;
        void this.drainRestoreQueue(pad).catch(() => {
          if (pad.activeWs === activeWs && pad.ownerGen === ownerGen) activeWs?.close(1011, 'Pad restore failed');
        });
      }
    }
  }
}
