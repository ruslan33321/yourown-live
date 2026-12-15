import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent } from 'react';
import { LockKeyholeOpen, Minimize, Tablet } from 'lucide-react';
import { canScriptControlVolume } from '../renderer/codec-probe';
import { clampStageRowRatio, syncStageDockOrder } from '../shared/stage-layout';
import type { PadChannelItem, PadLayoutMode, PadSnapshot } from '../shared/types';
import { PadPairing } from './PadPairing';
import { PadPaneCard } from './PadPaneCard';
import { PadSidebarDrawer } from './PadSidebarDrawer';
import { PadTopBar } from './PadTopBar';
import { canInteractWithPad } from './pad-playback';
import { clampPadSplitRatio, computePadEffectiveMuted, getPadVisibleCount, isPadSlotIndex, loadPadWorkspace,
  normalizePadLayoutTransition, PAD_SLOT_INDICES, sanitizePadWorkspace, savePadWorkspace,
  type PadDanmakuPrefs, type PadSlotPrefs, type PadWorkspace } from './pad-storage';
import { usePadConnection } from './usePadConnection';

const DIVIDER_DOUBLE_TAP_MS = 380;

function applySnapshot(workspace: PadWorkspace, stream: PadSnapshot): PadSlotPrefs[] {
  const previous = workspace.slots[stream.slotIndex];
  if (!previous) return workspace.slots;
  const sameRef = JSON.stringify(previous.playRef) === JSON.stringify(stream.playRef);
  return workspace.slots.map((slot, index) => index !== stream.slotIndex ? slot : {
    ...slot,
    playRef: stream.playRef ?? null,
    danmakuEnabled: stream.playRef ? stream.danmakuEnabled : previous.danmakuEnabled,
    preferredQualityId: stream.qualities.find((option) => option.active)?.id ?? (sameRef ? previous.preferredQualityId : undefined),
    preferredLineId: stream.lines.find((option) => option.active)?.id ?? (sameRef ? previous.preferredLineId : undefined),
  });
}

function PadWorkspaceView({ onRevoked }: { onRevoked: () => void }) {
  const [workspace, setWorkspace] = useState(loadPadWorkspace);
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeSlot, setActiveSlot] = useState(0);
  const [zoomedSlotIndex, setZoom] = useState<number | null>(null);
  const [immersive, setImmersive] = useState(false);
  const [touchLocked, setTouchLocked] = useState(false);
  const [documentHidden, setDocumentHidden] = useState(document.hidden);
  const [notices, setNotices] = useState<Partial<Record<number, string>>>({});
  const [opening, setOpening] = useState<ReadonlySet<number>>(new Set());
  const openRequests = useRef(new Map<number, object>());
  const [canControlVolume] = useState(canScriptControlVolume);
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLElement>(null);
  const dockOrderRef = useRef<number[]>([]);
  const dividerDrag = useRef<{ pointerId: number; x: number; y: number; moved: boolean } | null>(null);
  const lastDividerTap = useRef<{ at: number; x: number; y: number; reset: boolean } | null>(null);
  const visibleCount = getPadVisibleCount(workspace);
  const stageMain = workspace.stageMainSlotIndex;
  const allowed = canInteractWithPad(touchLocked);
  const dockOrder = syncStageDockOrder(dockOrderRef.current, visibleCount, stageMain);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);

  const updateSlot = (slotIndex: number, patch: Partial<PadSlotPrefs>) => {
    setWorkspace((previous) => ({ ...previous, slots: previous.slots.map((slot, index) =>
      index === slotIndex ? { ...slot, ...patch } : slot,
    ) }));
  };

  const setNotice = (slotIndex: number, text?: string) => setNotices((current) => ({ ...current, [slotIndex]: text }));
  const connection = usePadConnection({
    getWorkspace: () => workspaceRef.current,
    onWelcome: (slots, coldRestore) => {
      setNotices({});
      if (!coldRestore) setWorkspace((previous) => slots.reduce(
        (current, stream) => ({ ...current, slots: applySnapshot(current, stream) }), previous,
      ));
    },
    onSlot: (stream) => {
      setWorkspace((previous) => ({ ...previous, slots: applySnapshot(previous, stream) }));
      setNotice(stream.slotIndex);
    },
    onLibrary: (channels) => {
      const ids = new Set(channels.map((channel) => channel.id));
      setWorkspace((previous) => sanitizePadWorkspace(previous, ids));
    },
    onRestoreFailure: (slotIndex, error) => {
      if (!openRequests.current.has(slotIndex)) setNotice(slotIndex, error);
      if (!connection.slotsRef.current[slotIndex]?.playRef && /已失效|已删除/.test(error)) {
        updateSlot(slotIndex, { playRef: null });
      }
    },
    onRevoked,
  });
  const phase = connection.phase;

  useEffect(() => {
    if (phase === 'connected') savePadWorkspace(workspace);
  }, [phase, workspace]);

  useEffect(() => {
    const updateVisibility = () => setDocumentHidden(document.hidden);
    document.addEventListener('visibilitychange', updateVisibility);
    const viewport = window.visualViewport;
    function resizeSheet() {
      if (!viewport) return;
      document.documentElement.style.setProperty('--pad-visible-top', `${viewport.offsetTop}px`);
      document.documentElement.style.setProperty('--pad-visible-height', `${viewport.height}px`);

      // 键盘缩小面板后，保持正在输入的屏蔽词和添加按钮可见。
      const row = document.activeElement?.closest<HTMLElement>('.dm-kw-input-row');
      const sheet = row?.closest<HTMLElement>('.pad-danmaku-sheet');
      if (row && sheet) {
        const visibleBottom = sheet.getBoundingClientRect().bottom - 12;
        const rowBottom = row.getBoundingClientRect().bottom;
        if (rowBottom > visibleBottom) sheet.scrollTop += rowBottom - visibleBottom;
      }
    }
    resizeSheet();
    viewport?.addEventListener('resize', resizeSheet);
    viewport?.addEventListener('scroll', resizeSheet);
    return () => {
      document.removeEventListener('visibilitychange', updateVisibility);
      viewport?.removeEventListener('resize', resizeSheet);
      viewport?.removeEventListener('scroll', resizeSheet);
      document.documentElement.style.removeProperty('--pad-visible-top');
      document.documentElement.style.removeProperty('--pad-visible-height');
    };
  }, []);

  const exitImmersive = useCallback(() => {
    setZoom(null);
    setImmersive(false);
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  }, []);
  useEffect(() => {
    let hadFullscreen = false;
    const onFullscreen = () => {
      if (!document.fullscreenElement && hadFullscreen) {
        setImmersive(false);
        setZoom(null);
      }
      hadFullscreen = Boolean(document.fullscreenElement);
    };
    document.addEventListener('fullscreenchange', onFullscreen);
    return () => document.removeEventListener('fullscreenchange', onFullscreen);
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && allowed && immersive && !drawerOpen &&
          !document.querySelector('[role="dialog"], .direct-dm-composer, .sc-history-drawer')) exitImmersive();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [allowed, drawerOpen, immersive, exitImmersive]);

  function enterImmersive(slot: number | null) {
    if (!allowed) return;
    if (immersive && zoomedSlotIndex === slot) return exitImmersive();
    setImmersive(true);
    setZoom(slot);
    closeDrawer();
    const root = rootRef.current;
    if (root?.requestFullscreen && !document.fullscreenElement) {
      void root.requestFullscreen().catch(() => {
        // 浏览器拒绝或未实现全屏时，保留页面内的沉浸布局。
      });
    }
  }

  function changeLayout(layout: PadLayoutMode, dock?: 1 | 2) {
    if (!allowed) return;
    const next = normalizePadLayoutTransition(workspace, layout, dock);
    const count = getPadVisibleCount(next);
    dockOrderRef.current = syncStageDockOrder(dockOrder, count, next.stageMainSlotIndex);
    setWorkspace(next);
    if (activeSlot >= count) setActiveSlot(next.stageMainSlotIndex);
  }

  function promote(slot: number) {
    if (!allowed || workspace.layout !== 'stage' || !isPadSlotIndex(slot) || slot >= visibleCount || stageMain === slot) return;
    dockOrderRef.current = syncStageDockOrder(dockOrder, visibleCount, slot, stageMain);
    setWorkspace((previous) => ({ ...previous, stageMainSlotIndex: slot }));
    setActiveSlot(slot);
  }

  function openDrawer(slot: number) {
    if (!allowed) return;
    setActiveSlot(slot);
    setDrawerOpen(true);
  }

  async function openChannel(slotIndex: number, channel: PadChannelItem) {
    if (!allowed || slotIndex >= visibleCount) return;
    const request = {};
    openRequests.current.set(slotIndex, request);
    setActiveSlot(slotIndex);
    closeDrawer();
    setNotice(slotIndex);
    setOpening((previous) => new Set(previous).add(slotIndex));
    const prefs = workspaceRef.current.slots[slotIndex];
    const sameChannel = prefs.playRef?.kind === 'channel' && prefs.playRef.channelId === channel.id;
    const result = await connection.command({
      type: 'PAD_OPEN_SLOT', slotIndex, playRef: { kind: 'channel', channelId: channel.id },
      preferredQualityId: sameChannel ? prefs.preferredQualityId : undefined,
      preferredLineId: sameChannel ? prefs.preferredLineId : undefined,
      danmakuEnabled: prefs.danmakuEnabled,
    });
    if (openRequests.current.get(slotIndex) !== request) return;
    openRequests.current.delete(slotIndex);
    setOpening((previous) => {
      const next = new Set(previous);
      next.delete(slotIndex);
      return next;
    });
    if (!result.ok) setNotice(slotIndex, result.error ?? '打开直播失败');
  }

  async function closeSlot(slotIndex: number) {
    if (!allowed) return;
    openRequests.current.delete(slotIndex);
    setOpening((previous) => {
      const next = new Set(previous);
      next.delete(slotIndex);
      return next;
    });
    const result = await connection.command({ type: 'PAD_CLOSE_SLOT', slotIndex });
    if (!result.ok) setNotice(slotIndex, result.error);
    else setWorkspace((previous) => previous.soloSlotIndex === slotIndex ? { ...previous, soloSlotIndex: null } : previous);
  }

  const isStage = workspace.layout === 'stage';
  const verticalDivider = workspace.layout === 'split-h';
  const hasDivider = visibleCount > 1 && zoomedSlotIndex === null;
  const ratio = isStage ? workspace.stageRowRatio : workspace.splitRatio;
  const setRatio = (value: number) => setWorkspace((previous) => isStage
    ? { ...previous, stageRowRatio: clampStageRowRatio(value) }
    : { ...previous, splitRatio: clampPadSplitRatio(value) });

  function resizeFromPointer(event: ReactPointerEvent) {
    const drag = dividerDrag.current;
    const rect = stageRef.current?.getBoundingClientRect();
    if (!allowed || drag?.pointerId !== event.pointerId || !rect) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 4) return;
    drag.moved = true;
    setRatio(verticalDivider ? (event.clientX - rect.left) * 100 / rect.width : (event.clientY - rect.top) * 100 / rect.height);
  }

  function preventDividerResetClick(event: ReactMouseEvent) {
    const last = lastDividerTap.current;
    // 分隔条复位后会移位，拦截浏览器投递到画面的同一次点击手势。
    if (last?.reset && performance.now() - last.at < DIVIDER_DOUBLE_TAP_MS &&
      Math.hypot(event.clientX - last.x, event.clientY - last.y) < 12) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  const liveChannels = connection.library.channels.filter((channel) =>
    (connection.statuses[channel.id]?.status ?? channel.liveStatus) === 'live',
  );
  const liveQuick = liveChannels.slice(0, 5);
  const nowInert = !allowed || phase === 'taken-over' || drawerOpen;
  const stageStyle = { '--pad-split': `${ratio}%`, '--pad-dock-count': workspace.stageDockCount } as CSSProperties;
  const updateDanmaku = (patch: Partial<PadDanmakuPrefs>) => {
    if (allowed) setWorkspace((previous) => ({ ...previous, ...patch }));
  };
  const lock = () => {
    closeDrawer();
    setTouchLocked(true);
  };

  return (
    <div className="pad-app" ref={rootRef} data-immersive={immersive || undefined} data-locked={touchLocked || undefined}>
      {!immersive && !touchLocked && (
        <div className="pad-topbar-area" inert={nowInert} aria-hidden={nowInert}>
          <PadTopBar workspace={workspace} liveCount={liveChannels.length} phase={phase}
            onLibrary={() => openDrawer(activeSlot)} onLayout={changeLayout}
            onMute={() => setWorkspace((previous) => ({ ...previous, globalMuted: !previous.globalMuted }))}
            onLock={lock} onImmersive={() => enterImmersive(null)} />
        </div>
      )}
      <main ref={stageRef} className="pad-stage" aria-label="直播画面" data-layout={workspace.layout}
        data-zoom={zoomedSlotIndex !== null || undefined} style={stageStyle} inert={nowInert} aria-hidden={nowInert}
        onClickCapture={preventDividerResetClick} onDoubleClickCapture={preventDividerResetClick}>
        {PAD_SLOT_INDICES.map((slotIndex) => {
          const visible = slotIndex < visibleCount && (zoomedSlotIndex === null || zoomedSlotIndex === slotIndex);
          const dock = zoomedSlotIndex === null && isStage && slotIndex !== stageMain;
          const dockPosition = dockOrder.indexOf(slotIndex);
          const style = zoomedSlotIndex === null && isStage
            ? { gridColumn: dock ? String(dockPosition + 1) : '1 / -1', gridRow: dock ? 2 : 1 } : undefined;
          return (
            <PadPaneCard key={slotIndex} slotIndex={slotIndex} style={style} connection={connection}
              visible={visible} obscured={!visible || documentHidden}
              priority={slotIndex === (zoomedSlotIndex ?? (isStage ? stageMain : activeSlot))}
              dock={dock} prefs={workspace.slots[slotIndex]} danmaku={workspace}
              muted={!visible || computePadEffectiveMuted(workspace, slotIndex)}
              solo={workspace.soloSlotIndex === slotIndex} zoomed={zoomedSlotIndex === slotIndex}
              touchLocked={touchLocked} canControlVolume={canControlVolume} liveChannels={liveQuick}
              opening={opening.has(slotIndex)} notice={notices[slotIndex]}
              onLibrary={() => openDrawer(slotIndex)} onPlay={(channel) => void openChannel(slotIndex, channel)}
              onClose={() => void closeSlot(slotIndex)} onPromote={() => promote(slotIndex)}
              onSolo={() => setWorkspace((previous) => ({ ...previous, soloSlotIndex: previous.soloSlotIndex === slotIndex ? null : slotIndex }))}
              onZoom={() => enterImmersive(slotIndex)}
              onMute={() => setWorkspace((previous) => {
                const isMuted = computePadEffectiveMuted(previous, slotIndex);
                return {
                  ...previous,
                  globalMuted: isMuted ? false : previous.globalMuted,
                  soloSlotIndex: previous.soloSlotIndex === null ? null : isMuted ? slotIndex : null,
                  slots: previous.slots.map((slot, index) => index === slotIndex ? { ...slot, muted: !isMuted } : slot),
                };
              })}
              onLocalPref={(patch) => updateSlot(slotIndex, patch)} onDanmaku={updateDanmaku} />
          );
        })}
        {hasDivider && allowed && (
          <button type="button" className="pad-divider" data-vertical={verticalDivider}
            aria-label="调整分屏比例，双击复位"
            onPointerDown={(event) => {
              if (!event.isPrimary || event.button !== 0) return;
              dividerDrag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={resizeFromPointer}
            onPointerUp={(event) => {
              const drag = dividerDrag.current;
              if (drag?.pointerId !== event.pointerId) return;
              dividerDrag.current = null;
              if (drag.moved) {
                lastDividerTap.current = null;
                return;
              }
              const now = performance.now();
              const previous = lastDividerTap.current;
              const reset = Boolean(previous && !previous.reset && now - previous.at < DIVIDER_DOUBLE_TAP_MS);
              lastDividerTap.current = { at: now, x: event.clientX, y: event.clientY, reset };
              if (reset) setRatio(isStage ? 74 : 50);
            }}
            onPointerCancel={() => { dividerDrag.current = null; }}
            onKeyDown={(event) => {
              if (event.key === 'Home') setRatio(isStage ? 74 : 50);
              else if (event.key === (verticalDivider ? 'ArrowLeft' : 'ArrowUp')) setRatio(ratio - 3);
              else if (event.key === (verticalDivider ? 'ArrowRight' : 'ArrowDown')) setRatio(ratio + 3);
              else return;
              event.preventDefault();
            }}><span /></button>
        )}
      </main>
      {immersive && allowed && phase !== 'taken-over' && (
        <button type="button" className="pad-immersive-exit pad-icon-btn" aria-label="退出沉浸模式"
          inert={drawerOpen} onClick={exitImmersive}><Minimize size={18} /></button>
      )}
      {touchLocked && phase !== 'taken-over' && (
        <button type="button" className="pad-unlock" onClick={() => setTouchLocked(false)}>
          <LockKeyholeOpen size={17} />解除触控锁
        </button>
      )}
      {drawerOpen && allowed && phase !== 'taken-over' && (
        <PadSidebarDrawer connection={connection} activeSlot={activeSlot} visibleCount={visibleCount}
          onClose={closeDrawer} onPlay={(slot, channel) => void openChannel(slot, channel)} onExpired={onRevoked} />
      )}
      {phase === 'taken-over' && (
        <div className="pad-takeover">
          <section className="pad-entry-card" role="dialog" aria-modal="true" aria-label="平板主控已切换">
            <div className="pad-entry-icon"><Tablet size={27} /></div>
            <h1>已在其他标签页或主屏窗口接管</h1>
            <p>要在当前窗口继续播放，请重新取得这台平板的控制权。</p>
            <button type="button" className="pad-primary" onClick={connection.takeover}>在此处接管</button>
          </section>
        </div>
      )}
    </div>
  );
}

export function PadApp() {
  const [paired, setPaired] = useState(false);
  const onPaired = useCallback(() => setPaired(true), []);
  const onRevoked = useCallback(() => setPaired(false), []);
  return paired ? <PadWorkspaceView onRevoked={onRevoked} /> : <PadPairing onPaired={onPaired} />;
}
