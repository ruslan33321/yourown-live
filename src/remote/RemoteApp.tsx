import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  MessageSquare,
  MessageSquareOff,
  Radio,
  RefreshCw,
  Smartphone,
  Tv,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { getChannelPlatformMeta } from '../shared/platforms';
import type {
  CastTvSettingsSnapshot,
  ChannelPlatform,
  DanmakuArea,
  LiveStatusState,
  StreamOptionItem,
} from '../shared/types';

const LEGACY_REMOTE_TOKEN_STORAGE_KEY = 'yl_cast_remote_token';

// Module-level single-flight guard so React 18/19 StrictMode double-effects in dev mode
// share the exact same one-time `#pair=...` HTTP exchange instead of racing/stranding on mount 2.
let sharedQrExchange: {
  token: string;
  promise: Promise<{ ok: boolean; error?: string }>;
} | null = null;

function exchangeRemoteQrOnce(pairToken: string): Promise<{ ok: boolean; error?: string }> {
  if (sharedQrExchange && sharedQrExchange.token === pairToken) {
    return sharedQrExchange.promise;
  }
  const promise = fetch('/cast/api/pair/remote-qr', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairToken }),
  })
    .then(async (resp) => {
      const data = (await resp.json()) as { ok?: boolean; error?: string };
      return {
        ok: Boolean(resp.ok && data?.ok),
        error: data?.error,
      };
    })
    .catch(() => ({
      ok: false,
      error: '配对请求失败，请确认手机与电脑连接同一 Wi-Fi',
    }));
  sharedQrExchange = { token: pairToken, promise };
  return promise;
}

function generateRandomCmdId(): string {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') {
      return `rc-${crypto.randomUUID()}`;
    }
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      let hex = '';
      for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
      }
      return `rc-${hex}`;
    }
  }
  return `rc-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

interface RemoteChannelItem {
  id: string;
  platform: ChannelPlatform;
  roomId: string;
  name: string;
  group: string;
  pinned: boolean;
  liveStatus: LiveStatusState;
  liveTitle?: string;
}

interface RemotePaneSummary {
  slotIndex: number;
  channelId: string | null;
  platform: ChannelPlatform | null;
  title: string;
  hasStream?: boolean;
  muted: boolean;
  volume: number;
  danmakuEnabled: boolean;
}

interface RemoteSnapshot {
  targetSlotIndex: number;
  panes: RemotePaneSummary[];
  channels: RemoteChannelItem[];
  tvSettings: CastTvSettingsSnapshot;
  stream: {
    epoch: number;
    slotIndex: number;
    platform: ChannelPlatform | null;
    roomId: string | null;
    title?: string;
    anchorName?: string;
    status: string;
    error?: string;
    qualities: StreamOptionItem[];
    lines: StreamOptionItem[];
    danmakuSupported: boolean;
  } | null;
  tvOnline: boolean;
  tvPlaying: boolean;
  tvMetrics: {
    protocol?: 'FLV' | 'HLS';
    resolution?: string;
    latencySec?: number | null;
  } | null;
}

export function RemoteApp() {
  const [authState, setAuthState] = useState<'checking' | 'unpaired' | 'paired'>('checking');
  const [pairNotice, setPairNotice] = useState<string | null>(null);
  const [manualPair, setManualPair] = useState<{
    requestId: string;
    claimSecret: string;
    code: string;
    expiresAt: number;
  } | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [remoteState, setRemoteState] = useState<RemoteSnapshot | null>(null);
  const [selectedGroup, setSelectedGroup] = useState<string>('全部');
  const [toast, setToast] = useState<string | null>(null);
  const [localVol, setLocalVol] = useState<number | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const pendingAckFeedbackRef = useRef<
    Map<string, { feedback: string; timer: number }>
  >(new Map());
  const toastTimerRef = useRef<number | null>(null);
  const volTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 1800);
  }, []);

  // Exchange one-time QR #pair=... token (StrictMode-safe) or verify existing HttpOnly cookie session
  useEffect(() => {
    let cancelled = false;
    try {
      localStorage.removeItem(LEGACY_REMOTE_TOKEN_STORAGE_KEY);
    } catch {
      // Ignore storage block
    }

    const hash = window.location.hash || '';
    const pairMatch = /[?#&]pair=([A-Za-z0-9_-]+)/.exec(hash);
    const pairToken = pairMatch?.[1] || sharedQrExchange?.token || '';
    if (pairMatch?.[1]) {
      try {
        window.history.replaceState(null, '', window.location.pathname);
      } catch {
        // Ignore
      }
    }

    const boot = async () => {
      if (pairToken) {
        const result = await exchangeRemoteQrOnce(pairToken);
        if (cancelled) return;
        if (result.ok) {
          setPairNotice(null);
          setAuthState('paired');
          return;
        }
        setPairNotice(result.error || '二维码已失效，请在电脑端刷新二维码后重扫');
      }

      try {
        const r = await fetch('/cast/api/session?role=remote', { credentials: 'same-origin' });
        const j = (await r.json()) as { authenticated?: boolean };
        if (cancelled) return;
        setAuthState(j?.authenticated ? 'paired' : 'unpaired');
      } catch {
        if (!cancelled) setAuthState('unpaired');
      }
    };

    void boot();
    return () => {
      cancelled = true;
    };
  }, []);

  const requestManualCode = async () => {
    setPairNotice(null);
    try {
      const resp = await fetch('/cast/api/pair/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'remote' }),
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        requestId?: string;
        claimSecret?: string;
        code?: string;
        expiresAt?: number;
        error?: string;
      };
      if (data.ok && data.requestId && data.claimSecret && data.code && data.expiresAt) {
        setManualPair({
          requestId: data.requestId,
          claimSecret: data.claimSecret,
          code: data.code,
          expiresAt: data.expiresAt,
        });
      } else {
        setPairNotice(data.error || '无法申请配对码');
      }
    } catch {
      setPairNotice('网络连接失败');
    }
  };

  useEffect(() => {
    if (authState !== 'unpaired' || !manualPair) return;
    let cancelled = false;
    const poll = window.setInterval(async () => {
      try {
        const resp = await fetch('/cast/api/pair/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestId: manualPair.requestId,
            claimSecret: manualPair.claimSecret,
          }),
        });
        const data = (await resp.json()) as {
          status?: string;
        };
        if (cancelled) return;
        if (data.status === 'approved') {
          setManualPair(null);
          setAuthState('paired');
        } else if (data.status === 'rejected' || resp.status === 404) {
          setManualPair(null);
          setPairNotice(data.status === 'rejected' ? '电脑端已拒绝配对请求' : '配对码已过期');
        }
      } catch {
        // Ignore
      }
    }, 1800);
    return () => {
      cancelled = true;
      window.clearInterval(poll);
    };
  }, [authState, manualPair]);

  useEffect(() => {
    if (authState !== 'paired') return;
    let disposed = false;
    let timer: number | null = null;
    let attempt = 0;
    let useEphemeralTicketFallback = false;

    const connect = async () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const qs = new URLSearchParams({ role: 'remote' });
      if (useEphemeralTicketFallback) {
        try {
          const tr = await fetch('/cast/api/ws-ticket', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ role: 'remote' }),
          });
          const tj = (await tr.json()) as { ok?: boolean; wsTicket?: string };
          if (tj?.ok && tj.wsTicket) {
            qs.set('wsTicket', tj.wsTicket);
          }
        } catch {
          // Proceed with cookie-only attempt
        }
      }
      if (disposed) return;
      let opened = false;
      const ws = new WebSocket(`${proto}//${window.location.host}/cast/ws?${qs.toString()}`);
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed) return;
        opened = true;
        attempt = 0;
        setWsConnected(true);
      };

      ws.onmessage = (ev) => {
        if (disposed || typeof ev.data !== 'string') return;
        try {
          const msg = JSON.parse(ev.data) as Record<string, unknown>;
          if (msg.type === 'REVOKED') {
            setRemoteState(null);
            setAuthState('unpaired');
            return;
          }
          if (msg.type === 'REMOTE_ACK' && typeof msg.cmdId === 'string') {
            const pending = pendingAckFeedbackRef.current.get(msg.cmdId);
            if (pending) {
              window.clearTimeout(pending.timer);
              pendingAckFeedbackRef.current.delete(msg.cmdId);
            }
            if (msg.ok === false) {
              showToast(typeof msg.error === 'string' ? msg.error : '操作失败');
            } else if (pending?.feedback) {
              showToast(pending.feedback);
            }
            return;
          }
          if (msg.type === 'REMOTE_STATE') {
            setRemoteState(msg as unknown as RemoteSnapshot);
            setLocalVol(null);
          }
        } catch {
          // Ignore
        }
      };

      ws.onclose = (ev) => {
        if (wsRef.current === ws) wsRef.current = null;
        setWsConnected(false);
        if (disposed) return;
        if (ev.code === 4001) {
          setRemoteState(null);
          setAuthState('unpaired');
          return;
        }
        const delay = Math.min(6000, Math.round(500 * Math.pow(1.6, Math.min(attempt, 5))));
        attempt += 1;
        timer = window.setTimeout(async () => {
          if (disposed) return;
          try {
            const r = await fetch('/cast/api/session?role=remote', { credentials: 'same-origin' });
            const j = (await r.json()) as { authenticated?: boolean };
            if (!j?.authenticated) {
              setAuthState('unpaired');
              return;
            }
            if (!opened) {
              useEphemeralTicketFallback = true;
            }
          } catch {
            // Retry WS
          }
          void connect();
        }, delay);
      };
    };

    void connect();
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      for (const item of pendingAckFeedbackRef.current.values()) {
        window.clearTimeout(item.timer);
      }
      pendingAckFeedbackRef.current.clear();
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [authState, showToast]);

  const sendCommand = useCallback(
    (payload: Record<string, unknown>, feedback?: string) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        showToast('正在重连电脑端...');
        return;
      }
      const cmdId = generateRandomCmdId();
      if (feedback) {
        const timeoutId = window.setTimeout(() => {
          if (pendingAckFeedbackRef.current.delete(cmdId)) {
            showToast('指令确认超时，请检查局域网连接');
          }
        }, 4000);
        pendingAckFeedbackRef.current.set(cmdId, { feedback, timer: timeoutId });
      }
      ws.send(
        JSON.stringify({
          type: 'REMOTE_COMMAND',
          cmdId,
          ...payload,
        })
      );
    },
    [showToast]
  );

  const groups = useMemo(() => {
    const set = new Set<string>(['全部', '正在直播']);
    for (const ch of remoteState?.channels || []) {
      if (ch.group && ch.group !== '全部') set.add(ch.group);
    }
    return Array.from(set);
  }, [remoteState?.channels]);

  const filteredChannels = useMemo(() => {
    const all = remoteState?.channels || [];
    const filtered = all.filter((c) => {
      if (selectedGroup === '全部') return true;
      if (selectedGroup === '正在直播') return c.liveStatus === 'live';
      return c.group === selectedGroup;
    });
    const rank = (s: LiveStatusState) => (s === 'live' ? 0 : s === 'replay' ? 1 : 2);
    return [...filtered].sort(
      (a, b) => Number(b.pinned) - Number(a.pinned) || rank(a.liveStatus) - rank(b.liveStatus)
    );
  }, [remoteState?.channels, selectedGroup]);

  if (authState === 'checking') {
    return (
      <div className="rm-page rm-center">
        <div className="rm-pair-card">
          <Smartphone size={28} />
          <h2>正在连接 YourOwn Live...</h2>
        </div>
      </div>
    );
  }

  if (authState === 'unpaired') {
    return (
      <div className="rm-page rm-center">
        <div className="rm-pair-card">
          <div className="rm-pair-icon">
            <Smartphone size={26} />
          </div>
          <h2>YourOwn Live 手机遥控器</h2>
          <p>请使用手机相机或微信扫描电脑端「大屏投屏」面板中的遥控二维码，或申请配对码在电脑端确认。</p>
          {pairNotice && <div className="rm-alert">{pairNotice}</div>}

          {manualPair ? (
            <div className="rm-code-wrap">
              <div className="rm-code-label">请在电脑端核对并点击「允许接入」</div>
              <div className="rm-code">{manualPair.code}</div>
            </div>
          ) : (
            <button type="button" className="rm-primary-btn" onClick={() => void requestManualCode()}>
              申请 6 位配对码连接
            </button>
          )}
        </div>
      </div>
    );
  }

  const stream = remoteState?.stream;
  const tvSettings = remoteState?.tvSettings;
  const targetSlot = remoteState?.targetSlotIndex ?? 0;
  const activePane = remoteState?.panes[targetSlot];
  const displayVol = localVol ?? tvSettings?.volume ?? 1;
  const isMuted = Boolean(tvSettings?.muted || displayVol === 0);

  return (
    <div className="rm-page">
      <header className="rm-header">
        <div className="rm-brand">
          <Tv size={18} />
          <span>YourOwn Live 遥控</span>
        </div>
        <span className={`rm-badge ${!wsConnected ? 'off' : remoteState?.tvPlaying ? 'live' : 'wait'}`}>
          {!wsConnected
            ? '重连中'
            : remoteState?.tvPlaying
              ? `大屏播放中${remoteState.tvMetrics?.resolution ? ` · ${remoteState.tvMetrics.resolution}` : ''}`
              : remoteState?.tvOnline
                ? '大屏在线待命'
                : '大屏未打开'}
        </span>
      </header>

      <section className="rm-card">
        <div className="rm-slot-tabs" role="tablist" aria-label="选择投射画面">
          {[0, 1, 2, 3].map((idx) => (
            <button
              key={idx}
              type="button"
              className={`rm-slot-tab ${targetSlot === idx ? 'active' : ''}`}
              onClick={() => sendCommand({ action: 'select-slot', slotIndex: idx }, `已切换投射 画面 ${idx + 1}`)}
            >
              画面 {idx + 1}
            </button>
          ))}
        </div>

        <div className="rm-now-playing">
          <div className="rm-now-info">
            <div className="rm-now-title">
              {stream?.anchorName || activePane?.title || `画面 ${targetSlot + 1}（空闲）`}
            </div>
            <div className="rm-now-sub">
              {stream?.title && stream.title !== stream.anchorName
                ? stream.title
                : stream?.status === 'offline'
                  ? '主播暂未开播'
                  : '点选下方收藏主播即可秒切大屏'}
            </div>
          </div>
          <button
            type="button"
            className="rm-icon-btn"
            onClick={() => sendCommand({ action: 'reload-stream' }, '已刷新大屏直播流')}
            title="刷新直播流"
          >
            <RefreshCw size={17} />
          </button>
        </div>

        <div className="rm-audio-row">
          <button
            type="button"
            className={`rm-icon-btn ${isMuted ? 'danger' : ''}`}
            onClick={() => sendCommand({ action: 'toggle-mute' }, isMuted ? '已恢复声音' : '已静音')}
          >
            {isMuted ? <VolumeX size={18} /> : <Volume2 size={18} />}
          </button>
          <input
            type="range"
            className="rm-slider"
            min={0}
            max={1}
            step={0.05}
            value={displayVol}
            onChange={(e) => {
              const v = Number(e.target.value);
              setLocalVol(v);
              if (volTimerRef.current !== null) window.clearTimeout(volTimerRef.current);
              volTimerRef.current = window.setTimeout(() => {
                volTimerRef.current = null;
                sendCommand({ action: 'set-volume', volume: v });
              }, 140);
            }}
          />
          <span className="rm-vol-val">{Math.round(displayVol * 100)}%</span>
        </div>

        {(stream?.qualities?.length || stream?.lines?.length) ? (
          <div className="rm-select-grid">
            {stream.qualities.length > 0 && (
              <select
                className="rm-select"
                value={stream.qualities.find((q) => q.active)?.id || stream.qualities[0].id}
                onChange={(e) => {
                  const chosen = stream.qualities.find((q) => q.id === e.target.value);
                  sendCommand(
                    { action: 'select-quality', qualityId: e.target.value },
                    `切换画质：${chosen?.label || e.target.value}`
                  );
                }}
              >
                {stream.qualities.map((q) => (
                  <option key={q.id} value={q.id} disabled={Boolean(q.locked)}>
                    画质：{q.label}{q.locked ? ' (需桌面登录)' : ''}
                  </option>
                ))}
              </select>
            )}

            {stream.lines.length > 0 && (
              <select
                className="rm-select"
                value={stream.lines.find((l) => l.active)?.id || stream.lines[0].id}
                onChange={(e) => {
                  const chosen = stream.lines.find((l) => l.id === e.target.value);
                  sendCommand(
                    { action: 'select-line', lineId: e.target.value },
                    `切换线路：${chosen?.label || e.target.value}`
                  );
                }}
              >
                {stream.lines.map((l) => (
                  <option key={l.id} value={l.id}>
                    线路：{l.label}
                  </option>
                ))}
              </select>
            )}
          </div>
        ) : null}

        <div className="rm-dm-bar">
          <button
            type="button"
            className={`rm-pill-btn ${tvSettings?.danmakuEnabled ? 'active' : ''}`}
            onClick={() =>
              sendCommand(
                { action: 'toggle-danmaku' },
                tvSettings?.danmakuEnabled ? '已关闭弹幕' : '已开启弹幕'
              )
            }
          >
            {tvSettings?.danmakuEnabled ? <MessageSquare size={14} /> : <MessageSquareOff size={14} />}
            <span>{tvSettings?.danmakuEnabled ? '弹幕开' : '弹幕关'}</span>
          </button>

          <div className="rm-seg">
            {(
              [
                ['third', '1/3屏'],
                ['half', '半屏'],
                ['full', '全屏'],
              ] as Array<[DanmakuArea, string]>
            ).map(([areaId, label]) => (
              <button
                key={areaId}
                type="button"
                className={tvSettings?.danmakuArea === areaId ? 'active' : ''}
                onClick={() =>
                  sendCommand({ action: 'update-danmaku-prefs', danmakuArea: areaId }, `弹幕区域：${label}`)
                }
              >
                {label}
              </button>
            ))}
          </div>

          <div className="rm-seg">
            {(
              [
                [1.15, '标准'],
                [1.45, '大字'],
                [1.8, '超大'],
              ] as Array<[number, string]>
            ).map(([sc, label]) => (
              <button
                key={sc}
                type="button"
                className={Math.abs((tvSettings?.danmakuScale ?? 1.45) - sc) < 0.1 ? 'active' : ''}
                onClick={() =>
                  sendCommand({ action: 'update-danmaku-prefs', danmakuScale: sc }, `大屏字号：${label}`)
                }
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </section>

      <section className="rm-channels-section">
        <div className="rm-group-scroll">
          {groups.map((g) => (
            <button
              key={g}
              type="button"
              className={`rm-group-chip ${selectedGroup === g ? 'active' : ''}`}
              onClick={() => setSelectedGroup(g)}
            >
              {g}
            </button>
          ))}
        </div>

        <div className="rm-channel-list">
          {filteredChannels.length === 0 ? (
            <div className="rm-empty">当前分组暂无主播</div>
          ) : (
            filteredChannels.map((ch) => {
              const meta = getChannelPlatformMeta(ch.platform);
              const isCurrent = activePane?.channelId === ch.id;
              return (
                <button
                  key={ch.id}
                  type="button"
                  className={`rm-channel-item ${isCurrent ? 'active' : ''}`}
                  onClick={() =>
                    sendCommand({ action: 'select-channel', channelId: ch.id }, `正在切换：${ch.name}`)
                  }
                >
                  <span
                    className="rm-plat-tag"
                    style={{ color: meta.color, background: meta.bgTint }}
                  >
                    {meta.shortName}
                  </span>
                  <div className="rm-ch-body">
                    <div className="rm-ch-name">{ch.name}</div>
                    {ch.liveTitle && <div className="rm-ch-sub">{ch.liveTitle}</div>}
                  </div>
                  <span className={`rm-status-dot ${ch.liveStatus}`}>
                    {ch.liveStatus === 'live' ? (
                      <>
                        <Radio size={11} />
                        <span>直播中</span>
                      </>
                    ) : ch.liveStatus === 'replay' ? (
                      <span>轮播</span>
                    ) : (
                      <span>未开播</span>
                    )}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </section>

      {toast && <div className="rm-toast">{toast}</div>}
    </div>
  );
}
