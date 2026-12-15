import { memo, useCallback, useEffect, useMemo, useReducer, useRef, useState, type RefObject } from 'react';
import { ChevronDown, ChevronUp, Lock, LockOpen, Sparkles, Trash2, X } from 'lucide-react';
import { useSuperChatPosition } from '../player/useSuperChatPosition';
import {
  applySuperChatEvent,
  applySuperChatSnapshot,
  clearRendererSuperChatCursor,
  createEmptyRendererSuperChatState,
  getVisibleRendererSuperChats,
  isSuperChatActive,
  resolveSuperChatPalette,
  type RendererSuperChatState,
} from '../../shared/superchat';
import type { PlaybackDanmakuQueue } from '../../shared/playback-danmaku-queue';
import type { PlatformId, SuperChatEvent, SuperChatItem, SuperChatSnapshot } from '../../shared/types';

type SuperChatListener = (ev: SuperChatEvent) => void;

const slotScListeners = new Map<number, Set<SuperChatListener>>();
let sharedScUnsub: (() => void) | null = null;

/**
 * Multi-listener per-slot SuperChat IPC bus (never overwrites sibling subscribers).
 */
export function subscribeSlotSuperChat(
  slotIndex: number,
  listener: SuperChatListener
): () => void {
  let set = slotScListeners.get(slotIndex);
  if (!set) {
    set = new Set();
    slotScListeners.set(slotIndex, set);
  }
  set.add(listener);

  if (!sharedScUnsub && typeof window.livehub?.onSuperChatEvent === 'function') {
    sharedScUnsub = window.livehub.onSuperChatEvent((ev) => {
      const listeners = slotScListeners.get(ev.slotIndex);
      if (!listeners || listeners.size === 0) return;
      for (const fn of Array.from(listeners)) {
        try {
          fn(ev);
        } catch {
          // Isolate listener errors
        }
      }
    });
  }

  return () => {
    const cur = slotScListeners.get(slotIndex);
    if (cur) {
      cur.delete(listener);
      if (cur.size === 0) {
        slotScListeners.delete(slotIndex);
      }
    }
    if (slotScListeners.size === 0 && sharedScUnsub) {
      sharedScUnsub();
      sharedScUnsub = null;
    }
  };
}

function compileMatchers(keywords: string[]): Array<(text: string) => boolean> {
  const matchers: Array<(text: string) => boolean> = [];
  for (const raw of keywords) {
    const k = raw.trim();
    if (!k) continue;
    if (k.length >= 2 && k.startsWith('/') && k.endsWith('/')) {
      try {
        const re = new RegExp(k.slice(1, -1), 'i');
        matchers.push((t) => re.test(t));
        continue;
      } catch {
        // Fallback to plain substring match
      }
    }
    const lower = k.toLowerCase();
    matchers.push((t) => t.toLowerCase().includes(lower));
  }
  return matchers;
}

function formatRemaining(expiresAt: number, nowMs: number): string {
  const sec = Math.max(0, Math.ceil((expiresAt - nowMs) / 1000));
  if (sec >= 60) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return s > 0 ? `剩 ${m}分${s}秒` : `剩 ${m}分钟`;
  }
  return `剩 ${sec}秒`;
}

function formatRelativeAge(ts: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 15) return '刚刚';
  if (diffSec < 60) return `${diffSec}秒前`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}分钟前`;
  const hr = Math.floor(min / 60);
  return `${hr}小时前`;
}

interface PanelState {
  sc: RendererSuperChatState;
  drawerOpen: boolean;
  unreadCount: number;
  toastItem: SuperChatItem | null;
  highlightedId: string | null;
  resyncSeq: number;
}

type PanelAction =
  | { type: 'reset' }
  | { type: 'reset-delivery' }
  | { type: 'snapshot'; snapshot: SuperChatSnapshot }
  | { type: 'event'; event: SuperChatEvent; matchers: Array<(text: string) => boolean> }
  | { type: 'set-drawer'; open: boolean }
  | { type: 'toggle-drawer' }
  | { type: 'open-item'; itemId: string }
  | { type: 'dismiss-toast' }
  | { type: 'clear-local' };

function createInitialPanelState(): PanelState {
  return {
    sc: createEmptyRendererSuperChatState(),
    drawerOpen: false,
    unreadCount: 0,
    toastItem: null,
    highlightedId: null,
    resyncSeq: 0,
  };
}

function panelReducer(state: PanelState, action: PanelAction): PanelState {
  switch (action.type) {
    case 'reset':
      return createInitialPanelState();

    case 'reset-delivery':
      return {
        ...createInitialPanelState(),
        sc: { ...state.sc, revision: 0, items: [] },
      };

    case 'snapshot': {
      const nextSc = applySuperChatSnapshot(state.sc, action.snapshot);
      if (nextSc === state.sc) return state;
      const roomChanged = nextSc.roomKey !== state.sc.roomKey;
      const toastStillExists =
        !roomChanged &&
        state.toastItem !== null &&
        nextSc.items.some((i) => i.id === state.toastItem!.id);
      return {
        ...state,
        sc: nextSc,
        toastItem: toastStillExists ? state.toastItem : null,
        unreadCount: roomChanged ? 0 : state.unreadCount,
        highlightedId: roomChanged ? null : state.highlightedId,
      };
    }

    case 'event': {
      const { state: nextSc, needsResync, newlyAdded } = applySuperChatEvent(
        state.sc,
        action.event
      );
      const delSet =
        action.event.deletedIds && action.event.deletedIds.length > 0
          ? new Set(action.event.deletedIds)
          : null;
      const roomChanged = nextSc.roomKey !== state.sc.roomKey;

      let nextToast = roomChanged ? null : state.toastItem;
      if (nextToast && delSet && delSet.has(nextToast.id)) {
        nextToast = null;
      }

      let nextUnread = roomChanged ? 0 : state.unreadCount;
      if (!state.drawerOpen && newlyAdded.length > 0) {
        const visibleNew =
          action.matchers.length === 0
            ? newlyAdded
            : newlyAdded.filter((item) => !action.matchers.some((fn) => fn(item.text)));
        if (visibleNew.length > 0) {
          nextUnread = Math.min(99, nextUnread + visibleNew.length);
          nextToast = visibleNew[0];
        }
      }

      const nextResyncSeq = needsResync ? state.resyncSeq + 1 : state.resyncSeq;
      if (
        nextSc === state.sc &&
        nextToast === state.toastItem &&
        nextUnread === state.unreadCount &&
        nextResyncSeq === state.resyncSeq
      ) {
        return state;
      }

      return {
        ...state,
        sc: nextSc,
        toastItem: nextToast,
        unreadCount: nextUnread,
        highlightedId: roomChanged ? null : state.highlightedId,
        resyncSeq: nextResyncSeq,
      };
    }

    case 'set-drawer':
      if (state.drawerOpen === action.open) return state;
      return {
        ...state,
        drawerOpen: action.open,
        unreadCount: action.open ? 0 : state.unreadCount,
        toastItem: action.open ? null : state.toastItem,
      };

    case 'toggle-drawer': {
      const nextOpen = !state.drawerOpen;
      return {
        ...state,
        drawerOpen: nextOpen,
        unreadCount: nextOpen ? 0 : state.unreadCount,
        toastItem: nextOpen ? null : state.toastItem,
      };
    }

    case 'open-item':
      return {
        ...state,
        drawerOpen: true,
        highlightedId: action.itemId,
        unreadCount: 0,
        toastItem: null,
      };

    case 'dismiss-toast':
      if (!state.toastItem) return state;
      return { ...state, toastItem: null };

    case 'clear-local':
      return {
        ...state,
        sc: clearRendererSuperChatCursor(state.sc),
        toastItem: null,
        unreadCount: 0,
        highlightedId: null,
      };
  }
}

interface SuperChatPanelProps {
  padMode?: boolean;
  miniMode?: boolean;
  playerRef: RefObject<HTMLDivElement | null>;
  slotIndex: number;
  platform?: PlatformId;
  streamKey: string;
  delayQueue?: PlaybackDanmakuQueue;
  paused?: boolean;
  deliveryRoomKey?: string;
  enabled: boolean;
  showSuperChat: boolean;
  isObscured?: boolean;
  blockKeywords?: string[];
  onDrawerOpenChange?: (open: boolean) => void;
  subscribeEvent?: (slotIndex: number, listener: SuperChatListener) => () => void;
  loadSnapshot?: (slotIndex: number) => Promise<SuperChatSnapshot | null>;
  resyncToken?: number;
  touchLocked?: boolean;
}

const MAX_ACTIVE_PILLS = 3;
const TOAST_AUTO_HIDE_MS = 10_000;

export const SuperChatPanel = memo(function SuperChatPanel({
  padMode = false,
  miniMode = false,
  playerRef,
  slotIndex,
  platform,
  streamKey,
  delayQueue,
  paused = false,
  deliveryRoomKey,
  enabled,
  showSuperChat,
  isObscured = false,
  blockKeywords = [],
  onDrawerOpenChange,
  subscribeEvent = subscribeSlotSuperChat,
  loadSnapshot,
  resyncToken,
  touchLocked = false,
}: SuperChatPanelProps) {
  const [state, dispatch] = useReducer(panelReducer, undefined, createInitialPanelState);
  const [toastHovered, setToastHovered] = useState(false);
  const [nowMs, setNowMs] = useState(() => delayQueue?.presentationTime() ?? Date.now());
  const updatePresentationTime = useCallback(() => {
    setNowMs(delayQueue?.presentationTime() ?? Date.now());
  }, [delayQueue]);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const snapshotReqRef = useRef(0);
  const matchers = useMemo(() => compileMatchers(blockKeywords), [blockKeywords]);
  const matchersRef = useRef(matchers);
  matchersRef.current = matchers;

  const isSupportedPlatform =
    platform === 'bilibili' || platform === 'douyu' || platform === 'huya';
  const canRender = enabled && showSuperChat && isSupportedPlatform && !isObscured;
  const effectiveDrawerOpen = canRender && !touchLocked && !miniMode && state.drawerOpen;

  // Report effective drawer open state to DirectPlayer so hidden/disabled panels never lock isIdleHidden
  useEffect(() => {
    onDrawerOpenChange?.(effectiveDrawerOpen);
  }, [effectiveDrawerOpen, onDrawerOpenChange]);

  useEffect(() => {
    return () => {
      onDrawerOpenChange?.(false);
    };
  }, [onDrawerOpenChange]);

  // Auto-close drawer when panel becomes unrenderable (toggle off / obscured)
  useEffect(() => {
    if ((!canRender || touchLocked) && state.drawerOpen) {
      dispatch({ type: 'set-drawer', open: false });
    }
  }, [canRender, touchLocked, state.drawerOpen]);

  // Reset UI state when room/stream changes
  useEffect(() => {
    snapshotReqRef.current += 1;
    dispatch({ type: 'reset' });
  }, [streamKey]);

  useEffect(() => {
    snapshotReqRef.current += 1;
    dispatch({ type: 'reset-delivery' });
    updatePresentationTime();
  }, [updatePresentationTime]);

  const fetchSnapshot = useCallback(
    (isCancelled: () => boolean) => {
      const loader = loadSnapshot ?? window.livehub?.getSuperChatSnapshot;
      if (!loader) return;
      const reqId = ++snapshotReqRef.current;
      void loader(slotIndex)
        .then((snap) => {
          if (isCancelled() || reqId !== snapshotReqRef.current || !snap ||
            (deliveryRoomKey && snap.deliveryRoomKey && snap.deliveryRoomKey !== deliveryRoomKey)) return;
          const displaySnapshot = () => {
            if (isCancelled()) return;
            dispatch({ type: 'snapshot', snapshot: snap });
            updatePresentationTime();
          };
          if (delayQueue) {
            delayQueue.enqueue(displaySnapshot);
          } else {
            displaySnapshot();
          }
        })
        .catch(() => {
          // Best-effort snapshot sync
        });
    },
    [slotIndex, delayQueue, deliveryRoomKey, updatePresentationTime, loadSnapshot]
  );

  // Subscribe to incremental SC events FIRST, then hydrate snapshot
  useEffect(() => {
    if (!enabled || !isSupportedPlatform) return;
    let cancelled = false;
    const isCancelled = () => cancelled;
    let lastReceived: SuperChatEvent | undefined;

    const unsub = subscribeEvent(slotIndex, (ev) => {
      if (cancelled || (deliveryRoomKey && ev.deliveryRoomKey && ev.deliveryRoomKey !== deliveryRoomKey)) return;
      const displayEvent = () => {
        if (cancelled) return;
        dispatch({ type: 'event', event: ev, matchers: matchersRef.current });
        updatePresentationTime();
      };
      if (delayQueue) {
        const revisionGap = lastReceived && (
          lastReceived.roomKey !== ev.roomKey ||
          lastReceived.leaseGeneration !== ev.leaseGeneration ||
          ev.revision > lastReceived.revision + 1
        );
        lastReceived = ev;
        // 快照与增量都按收到的时间进入队列，避免恢复通知经过两次延迟。
        if (ev.resyncRequired || revisionGap) fetchSnapshot(isCancelled);
        delayQueue.enqueue(displayEvent);
      } else {
        displayEvent();
      }
    });

    fetchSnapshot(isCancelled);
    const initialRetryTimer = window.setTimeout(() => fetchSnapshot(isCancelled), 450);

    return () => {
      cancelled = true;
      unsub();
      window.clearTimeout(initialRetryTimer);
    };
  }, [
    enabled, isSupportedPlatform, slotIndex, streamKey, fetchSnapshot, delayQueue, deliveryRoomKey,
    updatePresentationTime, subscribeEvent, resyncToken,
  ]);

  // Commit-phase resync effect when reducer detects a revision/room gap
  useEffect(() => {
    if (delayQueue || state.resyncSeq === 0 || !enabled || !isSupportedPlatform) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      fetchSnapshot(() => cancelled);
    }, 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [state.resyncSeq, enabled, isSupportedPlatform, fetchSnapshot, delayQueue]);

  // Scroll highlighted card into view after drawer commits
  useEffect(() => {
    if (!effectiveDrawerOpen || !state.highlightedId) return;
    const el = panelRef.current?.querySelector<HTMLElement>(
      `[data-sc-id="${CSS.escape(state.highlightedId)}"]`
    );
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [effectiveDrawerOpen, state.highlightedId]);

  const activeToast = useMemo(() => {
    if (!state.toastItem) return null;
    if (matchers.length > 0 && matchers.some((fn) => fn(state.toastItem!.text))) {
      return null;
    }
    return state.toastItem;
  }, [state.toastItem, matchers]);

  // Auto-hide transient SC toast unless hovered
  useEffect(() => {
    if (!activeToast || toastHovered || paused) return;
    const timer = window.setTimeout(() => {
      dispatch({ type: 'dismiss-toast' });
    }, TOAST_AUTO_HIDE_MS);
    return () => window.clearTimeout(timer);
  }, [activeToast, toastHovered, paused]);

  const visibleItems = useMemo(() => {
    const afterCursor = getVisibleRendererSuperChats(state.sc);
    if (matchers.length === 0) return afterCursor;
    return afterCursor.filter((item) => !matchers.some((fn) => fn(item.text)));
  }, [state.sc, matchers]);

  const activeItems = useMemo(
    () => visibleItems.filter((item) => isSuperChatActive(item, nowMs)),
    [visibleItems, nowMs]
  );

  // Tick 1s clock ONLY while drawer is open or active countdown pills are visible
  useEffect(() => {
    if (!canRender) return;
    if (!effectiveDrawerOpen && activeItems.length === 0) return;
    const timer = window.setInterval(updatePresentationTime, 1000);
    return () => window.clearInterval(timer);
  }, [canRender, effectiveDrawerOpen, activeItems.length, updatePresentationTime]);

  // Dismiss drawer when entering mini mode so Escape and controls stay unobstructed
  useEffect(() => {
    if (miniMode) {
      dispatch({ type: 'set-drawer', open: false });
    }
  }, [miniMode]);

  // Dismiss drawer on outside pointerdown or Escape ONLY when drawer is actually rendered
  useEffect(() => {
    if (!effectiveDrawerOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (panelRef.current && e.target instanceof Node && !panelRef.current.contains(e.target)) {
        dispatch({ type: 'set-drawer', open: false });
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      dispatch({ type: 'set-drawer', open: false });
      playerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [effectiveDrawerOpen, playerRef]);

  const compactMini = Boolean(miniMode);
  const visible = canRender && (visibleItems.length > 0 || (effectiveDrawerOpen && !compactMini));
  const { layout, locked, toggleLock, handlers, suppressClick } =
    useSuperChatPosition(playerRef, slotIndex, visible && !padMode && !compactMini && !touchLocked, !padMode && !compactMini);
  if (!visible) return null;

  const pillLimit = compactMini
    ? 1
    : padMode
      ? MAX_ACTIVE_PILLS
      : Math.min(MAX_ACTIVE_PILLS, Math.floor(layout.pillSpace / 48));
  const activePills = activeItems.slice(0, pillLimit);
  const inlineToast = !padMode && !compactMini && layout.inlineToast;
  const opensUp = !padMode && !compactMini && layout.opensUp;
  const lockLabel = locked ? '解锁 SC 位置' : '锁定 SC 位置';
  const panelStyle: React.CSSProperties | undefined = padMode || compactMini ? undefined : {
    left: layout.panelLeft,
    width: layout.panelWidth,
    maxHeight: Math.min(360, layout.panelHeight),
    ...(opensUp
      ? { top: layout.panelTop + layout.panelHeight, transform: 'translateY(-100%)' }
      : { top: layout.panelTop }),
  };

  return (
    <div
      ref={panelRef}
      className={`sc-overlay-anchor ${effectiveDrawerOpen ? 'is-open' : ''}`}
      inert={touchLocked}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div
        className="sc-bar-row"
        style={padMode || compactMini ? undefined : { left: layout.left, top: layout.top, width: layout.width, height: layout.height }}
      >
        {!effectiveDrawerOpen && !(activeToast && inlineToast) && activePills.length > 0 && (
          <div
            className="sc-active-pills"
            aria-label="生效中的醒目留言"
            style={padMode || compactMini ? undefined : {
              maxWidth: layout.pillSpace,
              [layout.pillsOnLeft ? 'right' : 'left']: 'calc(100% + 5px)',
            }}
          >
            {activePills.map((item) => {
              const palette = resolveSuperChatPalette(item.price, item.bgColor, item.headerColor);
              const totalMs = Math.max(1000, (item.durationSec ?? 60) * 1000);
              const remainMs = item.expiresAt ? Math.max(0, item.expiresAt - nowMs) : totalMs;
              const pct = Math.max(0, Math.min(100, (remainMs / totalMs) * 100));
              return (
                <button
                  key={item.id}
                  type="button"
                  className="sc-mini-pill"
                  style={{ '--sc-header': palette.headerColor } as React.CSSProperties}
                  title={`${item.user || '观众'} (${item.priceLabel})：${item.text}`}
                  disabled={touchLocked || compactMini}
                  onClick={compactMini ? undefined : () => dispatch({ type: 'open-item', itemId: item.id })}
                >
                  <span className="sc-mini-pill-price">{item.priceLabel}</span>
                  <span className="sc-mini-pill-progress" style={{ width: `${pct}%` }} />
                </button>
              );
            })}
          </div>
        )}

        <button
          type="button"
          className={`sc-toggle-capsule ${state.unreadCount > 0 ? 'has-unread' : ''} ${
            effectiveDrawerOpen && !compactMini ? 'active' : ''
          }`}
          aria-expanded={effectiveDrawerOpen && !compactMini}
          disabled={touchLocked || compactMini}
          aria-label={
            compactMini
              ? `醒目留言（${visibleItems.length}条）`
              : effectiveDrawerOpen
                ? '收起醒目留言历史'
                : `展开醒目留言历史（${visibleItems.length}条）`
          }
          title={
            compactMini
              ? `醒目留言（共 ${visibleItems.length} 条，返回主窗口可查看完整历史）`
              : (effectiveDrawerOpen ? '收起醒目留言 (Esc)' : `查看历史醒目留言（共 ${visibleItems.length} 条）`) +
                (padMode ? '' : locked ? ' · 位置已锁定' : ' · 拖动调整位置')
          }
          data-locked={padMode || compactMini ? undefined : locked}
          {...(padMode || compactMini ? undefined : handlers)}
          onClick={(e) => {
            if (compactMini) return;
            if (padMode || e.detail === 0 || !suppressClick()) dispatch({ type: 'toggle-drawer' });
          }}
        >
          <Sparkles size={11} className="sc-capsule-icon" />
          <span className="sc-capsule-label">SC</span>
          <span className="sc-capsule-count">{visibleItems.length}</span>
          {state.unreadCount > 0 && !effectiveDrawerOpen && (
            <span className="sc-unread-dot" aria-hidden="true" />
          )}
          {!compactMini && (effectiveDrawerOpen !== opensUp ? <ChevronUp size={12} /> : <ChevronDown size={12} />)}
        </button>
        {!padMode && !compactMini && (
          <button
            type="button"
            className="sc-position-lock"
            aria-label={lockLabel}
            aria-pressed={locked}
            title={lockLabel}
            disabled={touchLocked}
            onClick={toggleLock}
          >
            {locked ? <Lock size={13} /> : <LockOpen size={13} />}
          </button>
        )}
      </div>

      {(!effectiveDrawerOpen || compactMini) && activeToast && (padMode || compactMini || layout.toastWidth > 0) && (
        <div
          className={`sc-toast-card ${inlineToast ? 'is-inline' : ''}`}
          role="status"
          style={
            {
              ...(!padMode && !compactMini && {
                ...(inlineToast ? { top: layout.top, height: layout.height } : panelStyle),
                left: layout.toastLeft,
                width: layout.toastWidth,
              }),
              '--sc-header': resolveSuperChatPalette(
                activeToast.price,
                activeToast.bgColor,
                activeToast.headerColor
              ).headerColor,
              '--sc-bg': resolveSuperChatPalette(
                activeToast.price,
                activeToast.bgColor,
                activeToast.headerColor
              ).bgColor,
            } as React.CSSProperties
          }
          onMouseEnter={() => setToastHovered(true)}
          onMouseLeave={() => setToastHovered(false)}
          onClick={touchLocked || compactMini ? undefined : () => dispatch({ type: 'open-item', itemId: activeToast.id })}
        >
          <div className="sc-card-head">
            <span className="sc-card-price">{activeToast.priceLabel}</span>
            <span className="sc-card-user">{activeToast.user || '观众'}</span>
            <button
              type="button"
              className="sc-toast-close"
              aria-label="关闭醒目留言提示"
              disabled={touchLocked}
              onClick={(e) => {
                e.stopPropagation();
                dispatch({ type: 'dismiss-toast' });
              }}
            >
              <X size={11} />
            </button>
          </div>
          <div className="sc-card-body is-clamped">{activeToast.text}</div>
        </div>
      )}

      {effectiveDrawerOpen && !compactMini && (
        <div className="sc-history-drawer" style={panelStyle} role="region" aria-label="醒目留言历史">
          <div className="sc-drawer-header">
            <div className="sc-drawer-title">
              <Sparkles size={12} />
              <span>醒目留言</span>
              <span className="sc-drawer-meta">
                {visibleItems.length} 条
                {activeItems.length > 0 ? ` · ${activeItems.length} 条展示中` : ''}
              </span>
            </div>
            <div className="sc-drawer-actions">
              {visibleItems.length > 0 && (
                <button
                  type="button"
                  className="sc-drawer-btn"
                  title="清空当前分屏显示的 SC 记录"
                  onClick={() => dispatch({ type: 'clear-local' })}
                >
                  <Trash2 size={11} />
                  <span>清空</span>
                </button>
              )}
              <button
                type="button"
                className="sc-drawer-btn"
                title="收起 (Esc)"
                onClick={() => dispatch({ type: 'set-drawer', open: false })}
              >
                <X size={12} />
              </button>
            </div>
          </div>

          <div className="sc-drawer-list">
            {visibleItems.length === 0 ? (
              <div className="sc-drawer-empty">暂无醒目留言记录</div>
            ) : (
              visibleItems.map((item) => {
                const palette = resolveSuperChatPalette(item.price, item.bgColor, item.headerColor);
                const active = isSuperChatActive(item, nowMs);
                const timeBadge =
                  active && item.expiresAt
                    ? formatRemaining(item.expiresAt, nowMs)
                    : formatRelativeAge(item.ts, nowMs);
                return (
                  <div
                    key={item.id}
                    data-sc-id={item.id}
                    className={`sc-history-card ${active ? 'is-active' : ''} ${
                      state.highlightedId === item.id ? 'is-highlighted' : ''
                    }`}
                    style={
                      {
                        '--sc-header': palette.headerColor,
                        '--sc-bg': palette.bgColor,
                      } as React.CSSProperties
                    }
                  >
                    <div className="sc-card-head">
                      <span className="sc-card-price">{item.priceLabel}</span>
                      <span className="sc-card-user">{item.user || '观众'}</span>
                      <span className={`sc-card-time ${active ? 'is-live' : ''}`}>{timeBadge}</span>
                    </div>
                    <div className="sc-card-body">{item.text}</div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
});
