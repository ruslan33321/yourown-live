import { useCallback, useEffect, useRef, useState } from 'react';
import { probeCodecCapabilities } from '../renderer/codec-probe';
import type { DanmakuMessage, DanmakuStatusEvent, LiveRoomStatus, PadChannelItem, PadDanmakuEventFrame,
  PadPlatformAuthSummary, PadSlotPlayRef, PadSnapshot, SendDanmakuResult, SuperChatEvent, SuperChatSnapshot } from '../shared/types';
import { makePadCommandId, padFetch } from './pad-api';
import { matchesPadLease } from './pad-playback';
import { buildPadRestoreSlots, isPadSlotIndex, type PadWorkspace } from './pad-storage';

type Mode = 'connect' | 'resume' | 'takeover';
type Phase = 'connecting' | 'connected' | 'reconnecting' | 'taken-over' | 'revoked';
type SlotCommand = { slotIndex: number } & (
  | { type: 'PAD_OPEN_SLOT'; playRef: PadSlotPlayRef; preferredQualityId?: string; preferredLineId?: string; danmakuEnabled: boolean }
  | { type: 'PAD_CLOSE_SLOT' }
  | ({ expectedEpoch: number } & (
    | { type: 'PAD_SET_PLAYBACK_INTENT'; mode: 'active' | 'suspended' }
    | { type: 'PAD_SET_DANMAKU'; enabled: boolean }
    | { type: 'PAD_SELECT_LINE'; lineId: string }
    | { type: 'PAD_SELECT_QUALITY'; qualityId: string }
    | { type: 'PAD_RECONNECT_SLOT'; reason: string }
    | { type: 'PAD_SEND_DANMAKU'; text: string }
  ))
);

type Library = {
  libraryRevision: number;
  channels: PadChannelItem[];
  customGroups: string[];
  hiddenDefaultGroups: string[];
};

type Stat = Pick<LiveRoomStatus, 'status' | 'title' | 'checkedAt'>;
type Statuses = Record<string, Stat>;
type Welcome = Library & {
  type: 'PAD_WELCOME';
  controllerToken: string;
  slots: PadSnapshot[];
  liveStatuses: Statuses;
  statusSeq: number;
  authSummary: PadPlatformAuthSummary;
};
type ServerFrame = Welcome | PadDanmakuEventFrame
  | ({ type: 'PAD_LIBRARY_SYNC' } & Library)
  | { type: 'PAD_SLOT_STREAM'; slotIndex: number; mediaEpoch: number; stream: PadSnapshot }
  | { type: 'PAD_LIVE_STATUSES'; statusSeq: number; statuses: Statuses }
  | { type: 'PAD_AUTH_SYNC'; authSummary: PadPlatformAuthSummary }
  | ({ type: 'PAD_ACK'; cmdId?: string } & SendDanmakuResult)
  | { type: 'PAD_TAKEN_OVER' | 'REVOKED' };

type SlotCallback<T> = (value: T) => void;

function subscribeToSlot<T>(listeners: Map<number, Set<SlotCallback<T>>>, slot: number, listener: SlotCallback<T>) {
  const group = listeners.get(slot) ?? new Set();
  listeners.set(slot, group);
  group.add(listener);
  return () => {
    group.delete(listener);
    if (group.size === 0) listeners.delete(slot);
  };
}

function deliverToSlot<T>(listeners: Map<number, Set<SlotCallback<T>>>, slot: number, value: T) {
  for (const listener of listeners.get(slot) ?? []) {
    try {
      listener(value);
    } catch {
      // 同一槽位的另一处视图仍可接收事件。
    }
  }
}

interface Options {
  getWorkspace: () => PadWorkspace;
  onWelcome: (slots: PadSnapshot[], coldRestore: boolean) => void;
  onSlot: (stream: PadSnapshot) => void;
  onLibrary: (channels: PadChannelItem[]) => void;
  onRestoreFailure: (slotIndex: number, reason: string) => void;
  onRevoked: () => void;
}

export function usePadConnection(options: Options) {
  const [phase, setPhase] = useState<Phase>('connecting');
  const [library, setLibrary] = useState<Library>({ libraryRevision: -1, channels: [], customGroups: [], hiddenDefaultGroups: [] });
  const [statuses, setStatuses] = useState<Statuses>({});
  const [auth, setAuth] = useState<PadPlatformAuthSummary>();
  const [slots, setSlots] = useState<PadSnapshot[]>([]);
  const [danmakuStatuses, setDanmakuStatuses] = useState<Record<number, DanmakuStatusEvent>>({});
  const [superChatResyncToken, setSuperChatResyncToken] = useState(0);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const slotsRef = useRef<PadSnapshot[]>([]);
  const wsRef = useRef<WebSocket | null>(null);
  const readyRef = useRef(false);
  const controllerTokenRef = useRef<string | undefined>(undefined);
  const connGenRef = useRef(0);
  const pending = useRef(new Map<string, (result: SendDanmakuResult) => void>());
  const danmakuListeners = useRef(new Map<number, Set<SlotCallback<DanmakuMessage[]>>>());
  const superChatListeners = useRef(new Map<number, Set<SlotCallback<SuperChatEvent>>>());
  const takeoverRef = useRef<() => void>(() => {});

  const command = useCallback((payload: SlotCommand): Promise<SendDanmakuResult> => {
    const ws = wsRef.current;
    if (!readyRef.current || ws?.readyState !== WebSocket.OPEN) {
      return Promise.resolve({ ok: false, error: '正在连接电脑，请稍后重试' });
    }
    const cmdId = makePadCommandId();
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => finish({ ok: false, error: '电脑响应超时，请重试' }), 30_000);
      function finish(result: SendDanmakuResult) {
        window.clearTimeout(timer);
        pending.current.delete(cmdId);
        resolve(result);
      }
      pending.current.set(cmdId, finish);
      try {
        ws.send(JSON.stringify({ ...payload, cmdId }));
      } catch {
        finish({ ok: false, error: '连接已断开' });
      }
    });
  }, []);

  const subscribeBatch = useCallback((slot: number, listener: SlotCallback<DanmakuMessage[]>) =>
    subscribeToSlot(danmakuListeners.current, slot, listener), []);
  const subscribeSuperChat = useCallback((slot: number, listener: SlotCallback<SuperChatEvent>) =>
    subscribeToSlot(superChatListeners.current, slot, listener), []);
  const loadSnapshot = useCallback(async (slotIndex: number) => {
    const snapshot = slotsRef.current[slotIndex];
    const leaseGen = snapshot?.danmakuLeaseGeneration;
    const roomKey = snapshot?.danmakuDeliveryRoomKey;
    const connection = connGenRef.current;
    if (!readyRef.current || leaseGen === undefined || !roomKey) return null;
    const query = new URLSearchParams({ slotIndex: String(slotIndex), leaseGen: String(leaseGen), roomKey });
    const result = await padFetch<{ ok: boolean; snapshot: SuperChatSnapshot | null }>(`pad/superchat?${query}`);
    return connection === connGenRef.current && readyRef.current &&
      matchesPadLease(slotsRef.current[slotIndex], leaseGen, roomKey) && result.ok
      ? result.snapshot : null;
  }, []);

  useEffect(() => {
    let disposed = false;
    let blocked = false;
    let retryTimer: number | undefined;
    let connectTimer: number | undefined;
    let attempt = 0;
    let ticketRequest: AbortController | undefined;
    let statusSeq = -1;
    let libraryRevision = -1;
    const restoreIds = new Map<string, number>();

    function clearTimers() {
      window.clearTimeout(retryTimer);
      window.clearTimeout(connectTimer);
      ticketRequest?.abort();
    }

    function disconnect(reason: string) {
      readyRef.current = false;
      connGenRef.current++;
      for (const finish of pending.current.values()) finish({ ok: false, error: reason });
      restoreIds.clear();
      const ws = wsRef.current;
      wsRef.current = null;
      ws?.close();
    }

    function stop(next: 'taken-over' | 'revoked') {
      blocked = true;
      clearTimers();
      disconnect(next === 'taken-over' ? '平板已在其他窗口接管' : '平板配对已撤销');
      controllerTokenRef.current = undefined;
      setPhase(next);
      if (next === 'revoked') optionsRef.current.onRevoked();
    }

    function retry(initialMode: Mode, withTicket: boolean) {
      if (disposed || blocked) return;
      setPhase('reconnecting');
      const mode = controllerTokenRef.current ? 'resume' : initialMode;
      const wait = Math.min(4000, 350 * 2 ** Math.min(attempt++, 5));
      window.clearTimeout(retryTimer);
      retryTimer = window.setTimeout(() => void connect(mode, withTicket), wait);
    }

    function acceptLibrary(frame: Library) {
      const { channels, libraryRevision: revision, customGroups, hiddenDefaultGroups } = frame;
      if (revision < libraryRevision) return;
      libraryRevision = revision;
      setLibrary({ channels, libraryRevision, customGroups, hiddenDefaultGroups });
      optionsRef.current.onLibrary(channels);
    }

    function acceptFrame(frame: ServerFrame, mode: Mode) {
      if (frame.type === 'PAD_WELCOME') {
        controllerTokenRef.current = frame.controllerToken;
        attempt = 0;
        readyRef.current = true;
        libraryRevision = -1;
        statusSeq = frame.statusSeq;
        slotsRef.current = frame.slots;
        setSlots(frame.slots);
        setDanmakuStatuses({});
        setStatuses(frame.liveStatuses);
        setAuth(frame.authSummary);
        optionsRef.current.onWelcome(frame.slots, mode !== 'resume' && frame.slots.every(({ status }) => status === 'idle'));
        acceptLibrary(frame);
        setSuperChatResyncToken((previous) => previous + 1);
        setPhase('connected');
        return;
      }
      if (frame.type === 'PAD_TAKEN_OVER' || frame.type === 'REVOKED') {
        stop(frame.type === 'REVOKED' ? 'revoked' : 'taken-over');
        return;
      }
      if (!readyRef.current) return;
      switch (frame.type) {
        case 'PAD_SLOT_STREAM': {
          const { slotIndex, mediaEpoch, stream } = frame;
          const old = slotsRef.current[slotIndex];
          if (!isPadSlotIndex(slotIndex) || stream.mediaEpoch !== mediaEpoch || stream.slotIndex !== slotIndex ||
              (old && mediaEpoch < old.mediaEpoch)) return;
          const next = [...slotsRef.current];
          next[slotIndex] = stream;
          slotsRef.current = next;
          setSlots(next);
          if (old?.danmakuLeaseGeneration !== stream.danmakuLeaseGeneration ||
            old?.danmakuDeliveryRoomKey !== stream.danmakuDeliveryRoomKey) {
            setDanmakuStatuses((current) => {
              const updated = { ...current };
              delete updated[slotIndex];
              return updated;
            });
          }
          optionsRef.current.onSlot(stream);
          return;
        }
        case 'PAD_LIBRARY_SYNC':
          acceptLibrary(frame);
          return;
        case 'PAD_LIVE_STATUSES':
          if (frame.statusSeq >= statusSeq) {
            statusSeq = frame.statusSeq;
            setStatuses(frame.statuses);
          }
          return;
        case 'PAD_AUTH_SYNC':
          setAuth(frame.authSummary);
          return;
        case 'PAD_ACK': {
          if (!frame.cmdId) return;
          const restoredSlot = restoreIds.get(frame.cmdId);
          restoreIds.delete(frame.cmdId);
          if (restoredSlot !== undefined && !frame.ok) {
            optionsRef.current.onRestoreFailure(restoredSlot, frame.error ?? '恢复画面失败');
          }
          pending.current.get(frame.cmdId)?.(frame);
          return;
        }
        case 'PAD_DANMAKU_BATCH':
        case 'PAD_DANMAKU_STATUS':
        case 'PAD_SUPERCHAT_EVENT': {
          const { slotIndex, leaseGeneration, deliveryRoomKey } = frame;
          if (!isPadSlotIndex(slotIndex) || !matchesPadLease(slotsRef.current[slotIndex], leaseGeneration, deliveryRoomKey)) return;
          if (frame.type === 'PAD_DANMAKU_BATCH') deliverToSlot(danmakuListeners.current, slotIndex, frame.batch);
          else if (frame.type === 'PAD_SUPERCHAT_EVENT') deliverToSlot(superChatListeners.current, slotIndex, frame.event);
          else setDanmakuStatuses((previous) => ({ ...previous, [slotIndex]: frame.status }));
        }
      }
    }

    async function connect(mode: Mode, withTicket = false) {
      if (disposed || blocked) return;
      clearTimers();
      const generation = ++connGenRef.current;
      const url = new URL('/cast/ws?role=pad', window.location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      if (withTicket) {
        const request = new AbortController();
        ticketRequest = request;
        const timeout = window.setTimeout(() => request.abort(), 4500);
        try {
          const result = await padFetch<{ ok?: boolean; wsTicket?: string }>('ws-ticket', { role: 'pad' }, request.signal);
          if (disposed || blocked || generation !== connGenRef.current) return;
          if (result.httpStatus === 401 || result.httpStatus === 403) {
            stop('revoked');
            return;
          }
          if (!result.wsTicket) {
            retry(mode, false);
            return;
          }
          url.searchParams.set('wsTicket', result.wsTicket);
        } catch {
          if (!disposed && !blocked && generation === connGenRef.current) retry(mode, false);
          return;
        } finally {
          window.clearTimeout(timeout);
        }
      }
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        retry(mode, !withTicket);
        return;
      }
      wsRef.current = ws;
      const current = () => !disposed && !blocked && generation === connGenRef.current && ws === wsRef.current;
      connectTimer = window.setTimeout(() => { if (current() && !readyRef.current) ws.close(); }, 8000);
      ws.onopen = () => {
        if (!current()) return;
        const codecs = probeCodecCapabilities();
        const restoreSlots = mode === 'resume' ? undefined : buildPadRestoreSlots(optionsRef.current.getWorkspace())
          .map((slot) => {
            const cmdId = makePadCommandId();
            restoreIds.set(cmdId, slot.slotIndex);
            return { ...slot, cmdId };
          });
        ws.send(JSON.stringify({ type: 'PAD_HELLO', mode, codecs, restoreSlots,
          controllerToken: mode === 'resume' ? controllerTokenRef.current : undefined }));
      };
      ws.onmessage = ({ data }) => {
        if (!current() || typeof data !== 'string') return;
        let frame: ServerFrame;
        try { frame = JSON.parse(data) as ServerFrame; } catch { return; }
        if (!frame || typeof frame !== 'object') return;
        if (frame.type === 'PAD_WELCOME') window.clearTimeout(connectTimer);
        acceptFrame(frame, mode);
      };
      ws.onclose = ({ code }) => {
        if (!current()) return;
        clearTimers();
        if (code === 4002 || code === 4001) {
          stop(code === 4002 ? 'taken-over' : 'revoked');
          return;
        }
        const hadWelcome = readyRef.current;
        disconnect('连接已断开');
        retry(mode, !hadWelcome && !withTicket);
      };
    }

    takeoverRef.current = () => {
      if (disposed || !blocked) return;
      blocked = false;
      attempt = 0;
      setPhase('connecting');
      void connect('takeover');
    };
    void connect('connect');
    return () => {
      disposed = true;
      clearTimers();
      disconnect('连接已关闭');
    };
  }, []);

  return {
    phase, library, statuses, auth, slots, slotsRef, superChatResyncToken, danmakuStatuses,
    command, subscribeBatch, subscribeSuperChat, loadSnapshot, takeover: () => takeoverRef.current(),
  };
}

export type PadConnection = ReturnType<typeof usePadConnection>;
