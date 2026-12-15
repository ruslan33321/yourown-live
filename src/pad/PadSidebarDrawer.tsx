import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Pin, Plus, RefreshCw, Search, Trash2, X } from 'lucide-react';
import { getVisibleGroups, PLATFORMS } from '../shared/platforms';
import type { PadChannelItem, PlatformId } from '../shared/types';
import { makePadCommandId, padFetch } from './pad-api';
import type { PadConnection } from './usePadConnection';

const PLATFORMS_FOR_INPUT: PlatformId[] = ['huya', 'douyu', 'bilibili', 'douyin', 'xiaohongshu'];

export function PadSidebarDrawer({ connection, activeSlot, visibleCount, onClose, onPlay, onExpired }: {
  connection: PadConnection;
  activeSlot: number;
  visibleCount: number;
  onClose: () => void;
  onPlay: (slot: number, channel: PadChannelItem) => void;
  onExpired: () => void;
}) {
  const { channels, customGroups, hiddenDefaultGroups } = connection.library;
  const { statuses } = connection;
  const [group, setGroup] = useState('全部');
  const [query, setQuery] = useState('');
  const [input, setInput] = useState('');
  const [liveOnly, setLiveOnly] = useState(false);
  const [needsPlatform, setNeedsPlatform] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [confirmId, setConfirmId] = useState<string>();
  const drawerOpen = useRef(false);
  useLayoutEffect(() => {
    drawerOpen.current = true;
    return () => { drawerOpen.current = false; };
  }, []);
  const groups = useMemo(() => getVisibleGroups(customGroups, hiddenDefaultGroups, channels),
    [customGroups, hiddenDefaultGroups, channels]);
  const currentGroup = groups.includes(group) ? group : '全部';
  const filtered = channels.filter((channel) =>
    (currentGroup === '全部' || channel.group === currentGroup) &&
    (!liveOnly || (statuses[channel.id]?.status ?? channel.liveStatus) === 'live') &&
    `${channel.name} ${channel.roomId} ${statuses[channel.id]?.title ?? channel.liveTitle ?? ''} ${PLATFORMS[channel.platform].name}`
      .toLowerCase().includes(query.trim().toLowerCase()),
  ).sort((first, second) => Number(second.pinned) - Number(first.pinned));

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function add(fallbackPlatform?: PlatformId) {
    if (!input.trim() || busy) return;
    setBusy(true);
    setMessage('');
    try {
      const result = await padFetch<{ ok?: boolean; error?: string; channel?: PadChannelItem; needsPlatform?: boolean; persisted?: boolean }>(
        'pad/channels/add', {
          input: input.trim(), fallbackPlatform, opId: makePadCommandId(),
          group: currentGroup === '全部' ? undefined : currentGroup,
        },
      );
      // 添加操作仍可写入共享库，关闭抽屉或改选主播后不再自动切台。
      if (!drawerOpen.current) return;
      if (result.httpStatus === 401) return onExpired();
      if (result.needsPlatform) {
        setNeedsPlatform(true);
      } else if (result.ok && result.channel) {
        setInput('');
        setNeedsPlatform(false);
        onPlay(activeSlot, result.channel);
      } else {
        setMessage(result.error ?? '添加失败，请检查直播链接或房间号');
      }
    } catch {
      setMessage('连接失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  async function update(path: string, body: object) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      const result = await padFetch<{ ok?: boolean; error?: string; persisted?: boolean }>(`pad/${path}`, body);
      if (result.httpStatus === 401) return onExpired();
      if (!result.ok) setMessage(result.error ?? '操作失败，请重试');
      else if (result.persisted === false) setMessage('频道库已更新，电脑端暂未写入磁盘');
      if (result.ok) setConfirmId(undefined);
    } catch {
      setMessage('连接失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="pad-drawer-backdrop" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <aside className="pad-drawer" role="dialog" aria-modal="true" aria-label="主播库">
        <div className="pad-sheet-head">
          <div><h2>主播库</h2><span className="pad-drawer-target">当前播放目标 · 画面 {activeSlot + 1}</span></div>
          <button type="button" className="pad-icon-btn" aria-label="关闭主播库" onClick={onClose}><X size={21} /></button>
        </div>
        <form className="pad-add" onSubmit={(event) => { event.preventDefault(); void add(); }}>
          <input aria-label="直播链接或房间号" placeholder="粘贴直播链接、分享文案或房间号"
            value={input} onChange={(event) => { setInput(event.target.value); setNeedsPlatform(false); }} />
          <button type="submit" className="pad-primary" disabled={busy || !input.trim()}><Plus size={17} />添加</button>
        </form>
        {needsPlatform && (
          <div className="pad-platform-choices" aria-label="选择房间号的平台">
            {PLATFORMS_FOR_INPUT.map((platform) =>
              <button key={platform} type="button" disabled={busy} onClick={() => void add(platform)}>{PLATFORMS[platform].shortName}</button>,
            )}
          </div>
        )}
        <div className="pad-library-tools">
          <label className="pad-search">
            <Search size={17} /><input aria-label="搜索主播" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索主播或房间号" />
          </label>
          <button type="button" aria-pressed={liveOnly} onClick={() => setLiveOnly((show) => !show)}>仅看开播</button>
          <button type="button" className="pad-icon-btn" aria-label="刷新开播状态" disabled={busy}
            onClick={() => void update('live-statuses/refresh', {})}><RefreshCw size={18} /></button>
        </div>
        <div className="pad-groups" role="group" aria-label="主播分组">
          {groups.map((item) => <button type="button" key={item} aria-pressed={currentGroup === item} onClick={() => setGroup(item)}>{item}</button>)}
        </div>
        {message && <div className="pad-inline-message" role="status">{message}</div>}
        <ul className="pad-channels">
          {filtered.length === 0 && <li className="pad-library-empty">{channels.length ? '没有符合条件的主播' : '主播库为空。可以粘贴链接添加主播。'}</li>}
          {filtered.map((channel) => {
            const status = statuses[channel.id]?.status ?? channel.liveStatus;
            const title = statuses[channel.id]?.title ?? channel.liveTitle;
            return (
              <li className="pad-channel" key={channel.id}>
                <button className="pad-channel-main" type="button" onClick={() => onPlay(activeSlot, channel)}>
                  <i className="pad-channel-state" data-status={status} aria-label={status === 'live' ? '直播中' : status === 'replay' ? '回放中' : status === 'offline' ? '离线' : '未知'} />
                  <span className="pad-channel-copy">
                    <strong>{channel.name}</strong>
                    <span><b>{PLATFORMS[channel.platform].shortName}</b>{title && ` · ${title}`}</span>
                  </span>
                </button>
                <div className="pad-channel-actions">
                  {visibleCount > 1 && Array.from({ length: visibleCount }, (_, slot) => (
                    <button type="button" key={slot} aria-label={`在画面 ${slot + 1} 播放 ${channel.name}`}
                      onClick={() => onPlay(slot, channel)}>{slot + 1}</button>
                  ))}
                  <button type="button" className="pad-icon-btn" aria-label={channel.pinned ? '取消置顶' : '置顶'}
                    aria-pressed={channel.pinned} disabled={busy}
                    onClick={() => void update('channels/pin', { channelId: channel.id, pinned: !channel.pinned, opId: makePadCommandId() })}><Pin size={16} /></button>
                  <button type="button" className="pad-icon-btn" aria-label={`删除 ${channel.name}`} disabled={busy}
                    onClick={() => setConfirmId(channel.id)}><Trash2 size={16} /></button>
                </div>
                {confirmId === channel.id && (
                  <div className="pad-channel-confirm">
                    <span>从共享主播库删除「{channel.name}」？</span>
                    <button type="button" onClick={() => setConfirmId(undefined)}>取消</button>
                    <button type="button" className="pad-danger" disabled={busy}
                      onClick={() => void update('channels/delete', { channelId: channel.id, opId: makePadCommandId() })}>删除</button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </aside>
    </div>
  );
}
