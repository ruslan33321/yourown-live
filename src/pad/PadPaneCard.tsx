import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { AudioLines, ChevronDown, Library, Maximize2, Minimize2, Plus, RefreshCw, X } from 'lucide-react';
import { createPortal } from 'react-dom';
import { PLATFORMS } from '../shared/platforms';
import type { PadChannelItem, PlatformId, StreamOptionItem } from '../shared/types';
import { DirectPlayer } from '../renderer/components/DirectPlayer';
import { canInteractWithPad } from './pad-playback';
import type { PadDanmakuPrefs, PadSlotPrefs } from './pad-storage';
import type { PadConnection } from './usePadConnection';
import { usePadPlayback } from './usePadPlayback';

interface Props {
  slotIndex: number;
  style?: CSSProperties;
  prefs: PadSlotPrefs;
  danmaku: PadDanmakuPrefs;
  connection: PadConnection;
  visible: boolean;
  obscured: boolean;
  priority: boolean;
  dock: boolean;
  muted: boolean;
  solo: boolean;
  zoomed: boolean;
  touchLocked: boolean;
  canControlVolume: boolean;
  opening: boolean;
  notice?: string;
  liveChannels: PadChannelItem[];
  onLibrary: () => void;
  onPlay: (channel: PadChannelItem) => void;
  onClose: () => void;
  onPromote: () => void;
  onSolo: () => void;
  onZoom: () => void;
  onMute: () => void;
  onLocalPref: (patch: Partial<PadSlotPrefs>) => void;
  onDanmaku: (patch: Partial<PadDanmakuPrefs>) => void;
}

type Picker = 'quality' | 'line';

export function PadPaneCard({
  slotIndex, style, prefs, danmaku, connection, visible, obscured, priority, dock, muted,
  solo, zoomed, touchLocked, canControlVolume, opening, notice, liveChannels,
  onLibrary, onPlay, onClose, onPromote, onSolo, onZoom, onMute, onLocalPref, onDanmaku,
}: Props) {
  const stream = connection.slots[slotIndex];
  const { command, slotsRef } = connection;
  const [picker, setPicker] = useState<Picker>();
  const [controlsVisible, setControlsVisible] = useState(false);
  const paneHeadRef = useRef<HTMLDivElement>(null);
  const [paneHeadHeight, setPaneHeadHeight] = useState(0);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<{ epoch: number; message: string }>();
  const connected = connection.phase === 'connected';
  const playback = usePadPlayback({
    slotIndex, stream, connected, takenOver: connection.phase === 'taken-over',
    busy: opening || working, obscured, muted, command,
  });
  const anchor = connection.library.channels.find((channel) => channel.id === stream?.channelId)?.name;
  const title = stream?.title || anchor || (stream?.roomId ? `房间 ${stream.roomId}` : '');
  const platform = stream?.platform;
  const mediaEpoch = stream?.mediaEpoch;
  const roomKey = platform && stream?.roomId ? `${platform}:${stream.roomId}` : '';
  const mayInteract = canInteractWithPad(touchLocked);
  const hasChannel = Boolean(stream?.playRef);
  const live = stream?.status === 'live';
  const issue = notice ?? playback.failure ?? (error?.epoch === mediaEpoch ? error?.message : undefined);

  useEffect(() => {
    const head = paneHeadRef.current;
    if (!head) return;
    const measure = () => setPaneHeadHeight(head.offsetHeight);
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(head);
    return () => observer.disconnect();
  }, [mayInteract, hasChannel]);

  useEffect(() => {
    if (touchLocked || !visible || opening || !connected) setPicker(undefined);
  }, [touchLocked, visible, opening, connected]);

  useEffect(() => {
    if (!picker) return;
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') setPicker(undefined);
    }
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [picker]);

  const reportError = useCallback((message: string, epoch?: number) => {
    if (epoch !== undefined && slotsRef.current[slotIndex]?.mediaEpoch === epoch) setError({ epoch, message });
  }, [slotIndex, slotsRef]);

  const reconnect = useCallback(async (reason = 'manual-refresh', epoch = mediaEpoch) => {
    if (epoch === undefined || !connected || opening || working) return;
    const current = slotsRef.current[slotIndex];
    if (current?.mediaEpoch !== epoch || current.playbackIntent === 'suspended') return;
    setError(undefined);
    setWorking(true);
    const result = await command({ type: 'PAD_RECONNECT_SLOT', reason, slotIndex, expectedEpoch: epoch });
    if (!result.ok) reportError(result.error ?? '重新连接失败', epoch);
    setWorking(false);
  }, [command, connected, mediaEpoch, opening, reportError, slotIndex, slotsRef, working]);

  const sendDanmaku = useCallback((target: PlatformId, roomId: string, text: string) => {
    const current = slotsRef.current[slotIndex];
    if (touchLocked || !current || current.platform !== target || current.roomId !== roomId ||
        current.mediaEpoch !== mediaEpoch || opening) {
      return Promise.resolve({ ok: false, error: '当前画面已变更，请重试' });
    }
    return command({ type: 'PAD_SEND_DANMAKU', slotIndex, expectedEpoch: current.mediaEpoch, text });
  }, [command, slotIndex, slotsRef, mediaEpoch, touchLocked, opening]);

  const auth = platform ? connection.auth?.[platform] : undefined;
  const options = picker === 'quality' ? stream?.qualities : stream?.lines;

  async function select(option: StreamOptionItem) {
    if (!picker || !mayInteract || !stream || working || playback.suspended) return;
    setPicker(undefined);
    setError(undefined);
    setWorking(true);
    const base = { slotIndex, expectedEpoch: stream.mediaEpoch };
    const result = await command(picker === 'quality'
      ? { ...base, type: 'PAD_SELECT_QUALITY', qualityId: option.id }
      : { ...base, type: 'PAD_SELECT_LINE', lineId: option.id });
    if (!result.ok) reportError(result.error ?? '切换失败', stream.mediaEpoch);
    setWorking(false);
  }

  return (
    <section className="pad-pane" style={{ ...style, '--pad-pane-head-height': `${paneHeadHeight}px` } as CSSProperties}
      hidden={!visible} aria-label={`画面 ${slotIndex + 1}`}
      data-dock={dock || undefined} data-controls={controlsVisible || !live || undefined}
      onClickCapture={(event) => {
        if (!dock || !hasChannel || !mayInteract || !(event.target instanceof Element) ||
          event.target.closest('button, input, [role="dialog"], .danmaku-chat-panel, .sc-overlay-anchor')) return;
        if (event.target.closest('.direct-video, .direct-audio-stage, .direct-player-root, .pad-pane-state')) {
          event.stopPropagation();
          onPromote();
        }
      }}
    >
      {live && stream ? (
        <DirectPlayer
          padMode
          slotIndex={slotIndex}
          platform={platform ?? undefined}
          roomId={stream.roomId ?? undefined}
          anchorName={anchor ?? title}
          roomTitle={stream.title}
          streamKey={roomKey}
          mediaEpoch={mediaEpoch}
          streamCodec={stream.codec}
          flvUrl={stream.flvProxyUrl}
          flvFallbackUrl={stream.flvFallbackProxyUrl}
          hlsUrl={stream.hlsProxyUrl}
          loaderType={stream.loaderType}
          reloadToken={0}
          muted={muted}
          volume={prefs.volume}
          fitMode={prefs.fitMode}
          canControlVolume={canControlVolume}
          touchLocked={touchLocked}
          isObscured={obscured}
          isPriorityPane={priority}
          suspended={playback.suspended || connection.phase === 'taken-over' || connection.phase === 'connecting'}
          externalPaused={playback.userPaused}
          onUserPausedChange={playback.setUserPaused}
          onPadControlsChange={setControlsVisible}
          isFullscreen={zoomed}
          onToggleFullscreen={onZoom}
          danmakuEnabled={stream.danmakuEnabled && stream.danmakuSupported}
          danmakuAuth={auth && { ready: auth.danmakuReady, revision: auth.revision }}
          isPlatformLoggedIn={auth?.loggedIn}
          danmakuDeliveryRoomKey={stream.danmakuDeliveryRoomKey}
          danmakuStatus={connection.danmakuStatuses[slotIndex]}
          danmakuSubscribeBatch={connection.subscribeBatch}
          superChatSubscribe={connection.subscribeSuperChat}
          superChatLoadSnapshot={connection.loadSnapshot}
          superChatResyncToken={connection.superChatResyncToken}
          {...danmaku}
          onChangeDanmakuArea={(danmakuArea) => onDanmaku({ danmakuArea })}
          onChangeDanmakuMode={(danmakuMode) => onDanmaku({ danmakuMode })}
          onChangeDanmakuOpacity={(danmakuOpacity) => onDanmaku({ danmakuOpacity })}
          onChangeDanmakuFontSize={(danmakuFontSize) => onDanmaku({ danmakuFontSize })}
          onChangeDanmakuSpeed={(danmakuSpeed) => onDanmaku({ danmakuSpeed })}
          onChangeDanmakuBlockKeywords={(danmakuBlockKeywords) => onDanmaku({ danmakuBlockKeywords })}
          onChangeDanmakuShowSuperChat={(danmakuShowSuperChat) => onDanmaku({ danmakuShowSuperChat })}
          onReconnectDanmaku={stream.danmakuSupported ? async () => {
            if (!connected || opening || working || !stream.danmakuEnabled) return;
            setWorking(true);
            const change = { type: 'PAD_SET_DANMAKU', slotIndex, expectedEpoch: stream.mediaEpoch } as const;
            const detached = await command({ ...change, enabled: false });
            if (detached.ok && slotsRef.current[slotIndex]?.mediaEpoch === stream.mediaEpoch) {
              const attached = await command({ ...change, enabled: true });
              if (!attached.ok) reportError(attached.error ?? '重连弹幕失败', stream.mediaEpoch);
            } else if (!detached.ok) reportError(detached.error ?? '重连弹幕失败', stream.mediaEpoch);
            setWorking(false);
          } : undefined}
          onToggleDanmaku={stream.danmakuSupported ? () => {
            void command({ type: 'PAD_SET_DANMAKU', slotIndex, expectedEpoch: stream.mediaEpoch, enabled: !stream.danmakuEnabled })
              .then((result) => { if (!result.ok && result.error) reportError(result.error, stream.mediaEpoch); });
          } : undefined}
          onSendDanmaku={sendDanmaku}
          onToggleFitMode={() => onLocalPref({ fitMode: prefs.fitMode === 'cover' ? 'contain' : 'cover' })}
          onChangeVolume={(volume) => onLocalPref({ volume })}
          onToggleMute={onMute}
          onReload={() => playback.suspended ? playback.retry() : void reconnect()}
          onAutoReconnect={reconnect}
          onPlaying={() => setError(undefined)}
          onError={reportError}
        />
      ) : (
        <div className="pad-pane-state">
          {hasChannel ? <AudioLines size={28} strokeWidth={1.5} /> : <Library size={29} strokeWidth={1.5} />}
          <strong>{opening ? '正在打开直播' : hasChannel ? (stream?.status === 'offline' ? '主播暂未开播' : '暂时无法播放') : '选择主播'}</strong>
          {(issue || stream?.error) && <p role="status">{issue ?? stream?.error}</p>}
          {mayInteract && !opening && (
            <div className="pad-empty-actions">
              <button type="button" className="pad-primary" onClick={onLibrary}><Plus size={17} />打开主播库</button>
              {hasChannel && <button type="button" disabled={!connected || working} onClick={() => void reconnect()}>
                <RefreshCw size={16} />重试
              </button>}
            </div>
          )}
          {mayInteract && !hasChannel && !opening && liveChannels.length > 0 && (
            <div className="pad-quick-live" aria-label="正在开播">
              {liveChannels.map((item) => (
                <button key={item.id} type="button" onClick={() => onPlay(item)}><i />{item.name}</button>
              ))}
            </div>
          )}
        </div>
      )}

      {mayInteract && hasChannel && (
        <div ref={paneHeadRef} className="pad-pane-head" inert={live && !controlsVisible && !dock}>
          <div className="pad-pane-identity">
            {platform && <span className="pad-platform">{PLATFORMS[platform].shortName}</span>}
            <strong title={title}>{anchor ?? title}</strong>
            {anchor && title !== anchor && <span className="pad-pane-title" title={title}>{title}</span>}
          </div>
          <div className="pad-pane-actions">
            {dock && <button type="button" onClick={onPromote}>切主屏</button>}
            {live && stream && stream.qualities.length > 0 && (
              <button type="button" aria-label="选择清晰度" disabled={!connected || playback.suspended || working}
                onClick={() => setPicker('quality')}>{stream.qualities.find((item) => item.active)?.label ?? '清晰度'}<ChevronDown size={14} /></button>
            )}
            {live && stream && stream.lines.length > 0 && (
              <button type="button" aria-label="选择线路" disabled={!connected || playback.suspended || working}
                onClick={() => setPicker('line')}>{stream.lines.find((item) => item.active)?.label ?? '线路'}<ChevronDown size={14} /></button>
            )}
            <button type="button" className="pad-icon-btn" aria-label={solo ? '取消独听' : '独听'} aria-pressed={solo} onClick={onSolo}>
              <AudioLines size={18} />
            </button>
            <button type="button" className="pad-icon-btn" aria-label={zoomed ? '退出全屏' : '全屏当前画面'} onClick={onZoom}>
              {zoomed ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
            </button>
            <button type="button" className="pad-icon-btn" aria-label="关闭画面" disabled={!connected} onClick={onClose}><X size={19} /></button>
          </div>
        </div>
      )}
      {live && (opening || issue) && (
        <div className="pad-pane-notice" role="status">
          {opening ? '正在打开直播' : issue}
          {mayInteract && playback.failure && <button type="button" onClick={playback.retry}>重试</button>}
        </div>
      )}

      {visible && mayInteract && picker && options && createPortal(
        <div className="pad-sheet-backdrop" onClick={(event) => event.target === event.currentTarget && setPicker(undefined)}>
          <section className="pad-sheet" role="dialog" aria-modal="true" aria-label={picker === 'quality' ? '清晰度' : '线路'}>
            <div className="pad-sheet-head">
              <strong>{picker === 'quality' ? '清晰度' : '线路'}</strong>
              <button type="button" className="pad-icon-btn" aria-label="关闭选择" onClick={() => setPicker(undefined)}><X size={20} /></button>
            </div>
            <div className="pad-picker-options">{options.map((option) => (
              <button type="button" key={option.id} aria-pressed={option.active} disabled={option.locked}
                onClick={() => void select(option)}>{option.label}{option.locked ? ' · 登录后可选' : ''}</button>
            ))}</div>
          </section>
        </div>, document.fullscreenElement ?? document.body,
      )}
    </section>
  );
}
