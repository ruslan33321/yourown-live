import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Info,
  PowerOff,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Tablet,
  Trash2,
  Tv,
  Wifi,
  X,
} from 'lucide-react';
import { formatBossKeyShortcut } from '../../shared/platforms';
import { renderQrSvg } from '../../shared/qrcode-svg';
import type { CastConfigPatch, CastServerStatus, PaneSlot } from '../../shared/types';

interface CastModalProps {
  status: CastServerStatus | null;
  panes: ReadonlyArray<PaneSlot>;
  bossKeyShortcut?: string;
  onClose: () => void;
  onUpdateConfig: (patch: CastConfigPatch) => Promise<void>;
  onRefreshRemoteQr: () => Promise<void>;
  onRefreshPadQr?: () => Promise<void>;
  onRespondPairing: (requestId: string, approve: boolean) => Promise<void>;
  onRevokeDevice: (deviceId: string) => Promise<void>;
  onStopAll: () => Promise<void>;
}

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

const DANMAKU_SCALE_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 1.15, label: '标准 1.15x' },
  { value: 1.45, label: '客厅 1.45x' },
  { value: 1.8, label: '超大 1.8x' },
];

function makeQrDataUri(text: string | null): string | null {
  if (!text) return null;
  try {
    const svg = renderQrSvg(text, { margin: 2 });
    return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  } catch {
    return null;
  }
}

export function CastModal({
  status,
  panes,
  bossKeyShortcut,
  onClose,
  onUpdateConfig,
  onRefreshRemoteQr,
  onRefreshPadQr,
  onRespondPairing,
  onRevokeDevice,
  onStopAll,
}: CastModalProps) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [portDraft, setPortDraft] = useState<string>(() => String(status?.port ?? 19527));
  const [busy, setBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<'tv' | 'pad' | 'remote' | null>(null);

  useEffect(() => {
    if (status?.port) {
      setPortDraft(String(status.port));
    }
  }, [status?.port]);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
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

    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      if (opener && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);

  const tvQrUri = useMemo(() => makeQrDataUri(status?.tvUrl ?? null), [status?.tvUrl]);
  const remoteQrUri = useMemo(
    () => makeQrDataUri(status?.remotePairingUrl ?? null),
    [status?.remotePairingUrl]
  );

  const padQrUri = useMemo(() => makeQrDataUri(status?.padPairingUrl ?? null), [status?.padPairingUrl]);
  const pairedPads = (status?.pairedDevices ?? []).filter((device) => device.role === 'pad');

  const pairedRemotes = useMemo(
    () => (status?.pairedDevices ?? []).filter((d) => d.role === 'remote'),
    [status?.pairedDevices]
  );

  const bossLabel = formatBossKeyShortcut(bossKeyShortcut, window.livehub?.platform) || '老板键';

  const handleCopy = async (text: string | null, key: 'tv' | 'pad' | 'remote') => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((cur) => (cur === key ? null : cur));
      }, 1800);
    } catch {
      // Ignore clipboard failures
    }
  };

  const handleCommitPort = async () => {
    const parsed = Number(portDraft.trim());
    if (!Number.isFinite(parsed) || parsed < 1024 || parsed > 65535) {
      setPortDraft(String(status?.port ?? 19527));
      return;
    }
    const cleanPort = Math.floor(parsed);
    if (cleanPort === status?.port) return;
    setBusy(true);
    try {
      await onUpdateConfig({ port: cleanPort });
    } finally {
      setBusy(false);
    }
  };

  const runAction = async (task: () => Promise<void>) => {
    setBusy(true);
    try {
      await task();
    } finally {
      setBusy(false);
    }
  };

  const activeTv = status?.activeTvDevice ?? null;

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={modalRef}
        className="modal-card cast-modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cast-modal-title"
      >
        <div className="modal-header">
          <div className="cast-header-title">
            <span className="cast-header-icon" aria-hidden="true">
              <Tv size={18} />
            </span>
            <div className="cast-header-text">
              <h2 id="cast-modal-title">
                <span>大屏投屏 · 平板伴侣 · 手机遥控</span>
                {status?.listening ? (
                  <span
                    className={`cast-status-chip ${
                      activeTv?.playing ? 'is-playing' : 'is-live'
                    }`}
                  >
                    <i className="cast-status-dot" />
                    <span>
                      {activeTv?.playing
                        ? '电视热播中'
                        : activeTv?.connected
                          ? '电视已连接'
                          : '局域网已就绪'}
                    </span>
                  </span>
                ) : (
                  <span className="cast-status-chip">默认关闭 · 仅本地可开</span>
                )}
              </h2>
              <p>同一局域网内，可投屏到电视、用平板多屏看播，或用手机控制电脑。</p>
            </div>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="关闭大屏投屏设置"
          >
            <X size={16} />
          </button>
        </div>

        {status?.error && (
          <div className="cast-error-banner" role="alert">
            <AlertTriangle size={15} />
            <span>{status.error}</span>
          </div>
        )}

        {(status?.pendingPairings?.length ?? 0) > 0 && (
          <div className="cast-pending-list" role="region" aria-label="待确认配对请求">
            {status!.pendingPairings.map((req) => (
              <div key={req.requestId} className="cast-pending-card">
                <div className="cast-pending-info">
                  <span className="cast-pending-code">{req.code}</span>
                  <div className="cast-pending-meta">
                    <strong>
                      {req.role === 'tv' ? '电视大屏请求配对' : req.role === 'pad' ? '平板端请求配对' : '手机遥控器请求配对'} ·{' '}
                      {req.deviceHint}
                    </strong>
                    <span>
                      来源 IP {req.ip} · 请核对屏幕上显示的 6 位配对码一致后再点允许
                    </span>
                  </div>
                </div>
                <div className="cast-pending-actions">
                  <button
                    type="button"
                    className="primary-btn"
                    disabled={busy}
                    onClick={() => void runAction(() => onRespondPairing(req.requestId, true))}
                  >
                    <ShieldCheck size={13} />
                    <span>允许接入</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    disabled={busy}
                    onClick={() => void runAction(() => onRespondPairing(req.requestId, false))}
                  >
                    <span>拒绝</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="cast-master-bar">
          <div
            className="cast-master-toggle"
            role="switch"
            tabIndex={0}
            aria-checked={Boolean(status?.enabled)}
            onClick={() => {
              if (busy || !status) return;
              void runAction(() => onUpdateConfig({ enabled: !status.enabled }));
            }}
            onKeyDown={(e) => {
              if ((e.key === 'Enter' || e.key === ' ') && !busy && status) {
                e.preventDefault();
                void runAction(() => onUpdateConfig({ enabled: !status.enabled }));
              }
            }}
          >
            <span className={`switch ${status?.enabled ? 'on' : ''}`} />
            <div className="cast-master-toggle-text">
              <strong>开启局域网大屏服务</strong>
              <span>
                {status?.listening && status.actualPort
                  ? `已绑定 ${status.bindAddress}:${status.actualPort}（仅限同一 Wi-Fi / 局域网配对访问）`
                  : '关闭时不监听任何局域网端口，保障公共网络隐私安全'}
              </span>
            </div>
          </div>

          <div className="cast-net-controls">
            <Wifi size={14} style={{ color: 'var(--text-3)' }} />
            <select
              className="cast-net-select"
              aria-label="选择局域网网卡"
              disabled={busy || (status?.interfaces.length ?? 0) === 0}
              value={status?.bindAddress || ''}
              onChange={(e) => {
                const addr = e.target.value;
                if (addr) {
                  void runAction(() => onUpdateConfig({ bindAddress: addr }));
                }
              }}
            >
              {(status?.interfaces.length ?? 0) === 0 ? (
                <option value="">未检测到局域网 IPv4 网卡</option>
              ) : (
                status!.interfaces.map((iface) => (
                  <option key={iface.id} value={iface.address}>
                    {iface.name} ({iface.address})
                  </option>
                ))
              )}
            </select>

            <div className="cast-port-group">
              <span className="cast-port-label">端口</span>
              <input
                className="cast-port-input"
                type="number"
                min={1024}
                max={65535}
                aria-label="投屏服务端口"
                value={portDraft}
                onChange={(e) => setPortDraft(e.target.value)}
                onBlur={() => void handleCommitPort()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleCommitPort();
                  }
                }}
              />
            </div>
          </div>
        </div>

        {status?.listening ? (
          <>
            <div className="cast-triple-grid">
              <div className="cast-panel-card">
                <div className="cast-panel-head">
                  <div className="cast-panel-title">
                    <Tv size={15} style={{ color: 'var(--accent-text)' }} />
                    <span>TV 大屏接收端</span>
                  </div>
                  <span className="cast-status-chip">单画面纯净直连</span>
                </div>

                <div className="cast-qr-row">
                  <div className="cast-qr-box">
                    {tvQrUri ? (
                      <img className="cast-qr-img" src={tvQrUri} alt="电视大屏地址二维码" />
                    ) : (
                      <span>...</span>
                    )}
                  </div>
                  <div className="cast-qr-guide">
                    <ol className="cast-qr-steps">
                      <li>1. 打开智能电视 / 盒子自带浏览器</li>
                      <li>2. 输入下方短地址（或扫码发送至电视）</li>
                      <li>3. 在本窗口点击「允许接入」完成首次配对</li>
                    </ol>
                  </div>
                </div>

                <div className="cast-url-box">
                  <code className="cast-url-code">{status.tvUrl}</code>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => void handleCopy(status.tvUrl, 'tv')}
                    title="复制电视端访问地址"
                  >
                    {copiedKey === 'tv' ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copiedKey === 'tv' ? '已复制' : '复制'}</span>
                  </button>
                </div>

                <div className="cast-field-row">
                  <span className="cast-field-label">投送画面槽位</span>
                  <div className="cast-pill-group" role="group" aria-label="选择投送到电视的画面槽位">
                    {[0, 1, 2, 3].map((idx) => {
                      const p = panes[idx];
                      const active = status.targetSlotIndex === idx;
                      return (
                        <button
                          key={idx}
                          type="button"
                          className={`cast-seg-btn ${active ? 'active' : ''}`}
                          title={p?.url ? `画面 ${idx + 1}：${p.title}` : `画面 ${idx + 1}（空闲）`}
                          onClick={() =>
                            void runAction(() => onUpdateConfig({ targetSlotIndex: idx }))
                          }
                        >
                          画面 {idx + 1}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="cast-field-row">
                  <span className="cast-field-label">电视弹幕字号</span>
                  <div className="cast-pill-group" role="group" aria-label="电视弹幕字号倍率">
                    {DANMAKU_SCALE_OPTIONS.map((opt) => {
                      const active = Math.abs(status.tvDanmakuScale - opt.value) < 0.05;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          className={`cast-seg-btn ${active ? 'active' : ''}`}
                          onClick={() =>
                            void runAction(() => onUpdateConfig({ tvDanmakuScale: opt.value }))
                          }
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {activeTv ? (
                  <div className="cast-device-row">
                    <div className="cast-device-meta">
                      <div className="cast-device-name">
                        <span>{activeTv.deviceHint}</span>
                        <span
                          className={`cast-status-chip ${
                            activeTv.playing
                              ? 'is-playing'
                              : activeTv.connected
                                ? 'is-live'
                                : ''
                          }`}
                        >
                          {activeTv.playing
                            ? '播放中'
                            : activeTv.connected
                              ? '待机在线'
                              : '已离线'}
                        </span>
                      </div>
                      <span className="cast-device-sub">
                        {activeTv.ip}
                        {activeTv.protocol ? ` · ${activeTv.protocol}` : ''}
                        {activeTv.resolution ? ` · ${activeTv.resolution}` : ''}
                        {typeof activeTv.latencySec === 'number'
                          ? ` · 延迟 ${activeTv.latencySec}s`
                          : ''}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="icon-btn"
                      disabled={busy}
                      onClick={() => void runAction(() => onRevokeDevice(activeTv.deviceId))}
                      title="断开并取消该电视的配对授权"
                    >
                      <Trash2 size={12} />
                      <span>断开</span>
                    </button>
                  </div>
                ) : (
                  <div className="cast-empty-device">暂未连接电视设备（等待访问 /tv 配对）</div>
                )}
              </div>

              <div className="cast-panel-card">
                <div className="cast-panel-head">
                  <div className="cast-panel-title">
                    <Tablet size={15} style={{ color: 'var(--accent-text)' }} />
                    <span>Pad 平板工作台</span>
                  </div>
                  {onRefreshPadQr && (
                    <button type="button" className="icon-btn" disabled={busy}
                      onClick={() => void runAction(onRefreshPadQr)}
                    >
                      <RefreshCw size={12} />
                      <span>刷新二维码</span>
                    </button>
                  )}
                </div>
                <div className="cast-qr-row">
                  <div className="cast-qr-box">
                    {padQrUri
                      ? <img className="cast-qr-img" src={padQrUri} alt="平板一次性配对二维码" />
                      : <span>…</span>}
                  </div>
                  <div className="cast-qr-guide">
                    <p>连接同一 Wi-Fi 后扫码，或打开地址并核对 6 位配对码。</p>
                    <p>共享主播库，独立播放最多 3 路直播。</p>
                  </div>
                </div>
                <div className="cast-url-box">
                  <code className="cast-url-code">{status.padUrl}</code>
                  <button type="button" className="icon-btn" disabled={!status.padUrl}
                    onClick={() => void handleCopy(status.padUrl, 'pad')}
                  >
                    {copiedKey === 'pad' ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copiedKey === 'pad' ? '已复制' : '复制'}</span>
                  </button>
                </div>
                <div className="cast-device-list">
                  {pairedPads.length === 0 && <div className="cast-empty-device">暂无已配对平板</div>}
                  {pairedPads.map((device) => (
                    <div key={device.deviceId} className="cast-device-row">
                      <div className="cast-device-meta">
                        <div className="cast-device-name">
                          <span>{device.deviceHint}</span>
                          <span className={`cast-status-chip ${device.connected ? 'is-live' : ''}`}>
                            {device.connected ? '在线' : '离线'}
                          </span>
                        </div>
                        <span className="cast-device-sub">
                          IP {device.ip}{device.connected ? ` · ${device.activeSlotCount ?? 0} 路播放中` : ''}
                        </span>
                      </div>
                      <button type="button" className="icon-btn" disabled={busy}
                        onClick={() => void runAction(() => onRevokeDevice(device.deviceId))}
                      >
                        <Trash2 size={12} />
                        <span>撤销</span>
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              <div className="cast-panel-card">
                <div className="cast-panel-head">
                  <div className="cast-panel-title">
                    <Smartphone size={15} style={{ color: 'var(--accent-text)' }} />
                    <span>手机遥控器</span>
                  </div>
                  <button
                    type="button"
                    className="icon-btn"
                    disabled={busy}
                    onClick={() => void runAction(onRefreshRemoteQr)}
                    title="立即作废旧二维码并生成新的一次性配对码"
                  >
                    <RefreshCw size={12} />
                    <span>刷新二维码</span>
                  </button>
                </div>

                <div className="cast-qr-row">
                  <div className="cast-qr-box">
                    {remoteQrUri ? (
                      <img className="cast-qr-img" src={remoteQrUri} alt="手机遥控器一次性配对二维码" />
                    ) : (
                      <span>...</span>
                    )}
                  </div>
                  <div className="cast-qr-guide">
                    <ol className="cast-qr-steps">
                      <li>1. 手机连同一 Wi-Fi，用相机或浏览器扫码</li>
                      <li>2. 一次性安全口令自动配对，躺沙发切主播</li>
                      <li>3. 支持切清晰度、切线路、调音量与弹幕开关</li>
                    </ol>
                  </div>
                </div>

                <div className="cast-url-box">
                  <code className="cast-url-code">
                    {status.tvUrl ? status.tvUrl.replace(/\/tv$/, '/remote') : ''}
                  </code>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() =>
                      void handleCopy(
                        status.tvUrl ? status.tvUrl.replace(/\/tv$/, '/remote') : null,
                        'remote'
                      )
                    }
                    title="复制手机遥控器入口地址（手动打开需 6 位码配对）"
                  >
                    {copiedKey === 'remote' ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copiedKey === 'remote' ? '已复制' : '复制'}</span>
                  </button>
                </div>

                <div className="cast-device-list">
                  {pairedRemotes.length === 0 ? (
                    <div className="cast-empty-device">暂未绑定手机遥控器（扫码即连）</div>
                  ) : (
                    pairedRemotes.map((rem) => (
                      <div key={rem.deviceId} className="cast-device-row">
                        <div className="cast-device-meta">
                          <div className="cast-device-name">
                            <span>{rem.deviceHint}</span>
                            <span className={`cast-status-chip ${rem.connected ? 'is-live' : ''}`}>
                              {rem.connected ? '在线' : '离线'}
                            </span>
                          </div>
                          <span className="cast-device-sub">IP {rem.ip}</span>
                        </div>
                        <button
                          type="button"
                          className="icon-btn"
                          disabled={busy}
                          onClick={() => void runAction(() => onRevokeDevice(rem.deviceId))}
                          title="移除该手机遥控器的授权"
                        >
                          <Trash2 size={12} />
                          <span>移除</span>
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>

            <div className="cast-prefs-card">
              <div
                className="cast-pref-switch-row"
                role="switch"
                tabIndex={0}
                aria-checked={status.localSuspendOnPlaying}
                onClick={() =>
                  void runAction(() =>
                    onUpdateConfig({ localSuspendOnPlaying: !status.localSuspendOnPlaying })
                  )
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    void runAction(() =>
                      onUpdateConfig({ localSuspendOnPlaying: !status.localSuspendOnPlaying })
                    );
                  }
                }}
              >
                <div className="cast-pref-text">
                  <strong>电视出画后本机自动省流挂起</strong>
                  <span>
                    确认电视首帧播放成功后自动卸载电脑端对应画面解码（节省双倍带宽与显卡负载；电视断开后自动恢复）
                  </span>
                </div>
                <span className={`switch ${status.localSuspendOnPlaying ? 'on' : ''}`} />
              </div>

              <div className="cast-boss-notice">
                <div className="cast-boss-notice-text">
                  <Info size={15} style={{ flexShrink: 0, marginTop: 2, color: 'var(--accent)' }} />
                  <span>
                    提示：投屏期间最小化窗口或按老板键（<strong>{bossLabel}</strong>
                    ）默认仅隐藏并静音电脑本机，<strong>客厅电视将继续播放与累计观看时长</strong>
                    。如需彻底结束大屏播放，请点击右侧按钮。
                  </span>
                </div>
                <button
                  type="button"
                  className="cast-stop-all-btn"
                  disabled={busy}
                  onClick={() => void runAction(onStopAll)}
                >
                  <PowerOff size={13} />
                  <span>一键停止投屏</span>
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className="cast-off-placeholder">
            <Tv size={26} style={{ color: 'var(--text-3)' }} />
            <strong>局域网大屏服务当前未开启</strong>
            <span>
              打开上方开关后，主进程将在所选局域网网卡启动防盗链流媒体网关与弹幕桥接服务，智能电视与手机无需安装任何
              App 即可配对观看与遥控。
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
