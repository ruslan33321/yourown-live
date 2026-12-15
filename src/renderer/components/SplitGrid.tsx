import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { detectPlatformFromUrl, isLivePlatform } from '../../shared/platforms';
import {
  resolveMiniAudioState,
  resolveMiniPaneState,
  type MiniAudioOverride,
} from '../../shared/mini-window';
import { DEFAULT_STAGE_ROW_RATIO, clampStageRowRatio, getVisibleSlotCount } from '../../shared/stage-layout';
import { RECORD_QUALITY_FOLLOW, RECORD_SETTING_DEFAULTS } from '../../shared/recorder-settings';
import type {
  AppSettings,
  AuthStatusMap,
  Channel,
  ChannelPlatform,
  ChannelQuickOption,
  DanmakuArea,
  DanmakuMode,
  DirectStreamResult,
  PaneSlot,
  PaneViewMode,
  PlatformId,
  SplitRatios,
} from '../../shared/types';
import { LivePane, type BookmarkFromPane, type PaneRoomBinding } from './LivePane';
import type { MiniSwitchablePaneItem } from './MiniWindowControls';
import type { RoomPlaybackDelayUpdate } from '../../shared/room-playback-delay';

interface SplitGridProps {
  settings: AppSettings;
  stageMainSlotIndex: number;
  stageDockOrder: ReadonlyArray<number>;
  onPromoteStageMain: (slotIndex: number) => void;
  bossHidden: boolean;
  authStatus: AuthStatusMap;
  reloadEpochs: Record<PlatformId, number>;
  slotReloadTicks: number[];
  channelOptions: ReadonlyArray<ChannelQuickOption>;
  activeSlotIndex: number;
  maximizedSlotIndex: number | null;
  fullscreenSlotIndex: number | null;
  miniSlotIndex: number | null;
  miniAlwaysOnTop: boolean;
  miniAudioOverride: MiniAudioOverride | null;
  onEnterMiniMode: (slotIndex: number) => void;
  onExitMiniMode: () => void;
  onToggleMiniAlwaysOnTop: () => void;
  onSwitchMiniSlot: (slotIndex: number) => void;
  onMiniToggleMute: () => void;
  onMiniChangeVolume: (volume: number) => void;
  webviewPreloadPath: string;
  onSelectPane: (slotIndex: number) => void;
  onToggleMaximize: (slotIndex: number) => void;
  onToggleFullscreen: (slotIndex: number) => void;
  onWebviewHtmlFullscreenChange: (slotIndex: number, entering: boolean) => void;
  onDetectedCategory: (binding: PaneRoomBinding, result: DirectStreamResult) => void;
  onBookmarkFromPane: BookmarkFromPane;
  getPaneNavigationGeneration: (slotIndex: number) => number;
  onChangeSplitRatios: (ratios: SplitRatios) => void;
  onLoadUrlInPane: (
    slotIndex: number,
    url: string,
    title?: string,
    channelId?: string | null,
    explicitPlatform?: ChannelPlatform | null,
    modeOverride?: PaneViewMode
  ) => void;
  onLoadChannelInPane: (slotIndex: number, channel: Channel) => void;
  onSelectChannelId: (slotIndex: number, channelId: string) => void;
  onToggleMute: (slotIndex: number) => void;
  onToggleSolo: (slotIndex: number) => void;
  onToggleMode: (slotIndex: number, mode: PaneViewMode) => void;
  onUpdateTitle: (slotIndex: number, title: string) => void;
  onChangeRoomPlaybackDelay: (update: RoomPlaybackDelayUpdate) => void;
  onUpdatePanePrefs: (
    slotIndex: number,
    patch: Partial<
      Pick<
        PaneSlot,
        | 'volume'
        | 'fitMode'
        | 'preferredQualityId'
        | 'preferredLineId'
        | 'danmakuEnabled'
        | 'webZoom'
        | 'webUserAgentMode'
      >
    >
  ) => void;
  onClearPane: (slotIndex: number) => void;
  onSwapPanes: (fromSlot: number, toSlot: number) => void;
  onLoginPlatform: (platform: PlatformId) => void;
  onChangeDanmakuArea: (area: DanmakuArea) => void;
  onChangeDanmakuOpacity: (opacity: number) => void;
  onChangeDanmakuFontSize: (size: number) => void;
  onChangeDanmakuSpeed: (speed: number) => void;
  onChangeDanmakuMode: (mode: DanmakuMode) => void;
  onChangeDanmakuBlockKeywords: (keywords: string[]) => void;
  onChangeDanmakuShowSuperChat: (show: boolean) => void;
  castTargetSlotIndex?: number | null;
  castSuspendedSlotIndex?: number | null;
  castTvDeviceLabel?: string;
  castTvMetricsText?: string;
  onOpenCastModal?: () => void;
  onResumeLocalFromCast?: () => void;
  onStopAllCasting?: () => void;
}

function getLayoutClassName(layout: AppSettings['layout']): string {
  if (layout === '1+2') return 'layout-1plus2';
  return `layout-${layout}`;
}

function getRowDividerTop(ratio: number, stageTrackInset: number | null): string {
  const offset = stageTrackInset === null ? 4 : (ratio / 100) * stageTrackInset;
  return `calc(${ratio}% - ${offset}px)`;
}

function getStageTrackInset(grid: HTMLDivElement): number {
  const rowGap = parseFloat(getComputedStyle(grid).rowGap) || 0;
  return grid.offsetHeight - grid.clientHeight + rowGap;
}

export function SplitGrid({
  settings,
  stageMainSlotIndex,
  stageDockOrder,
  onPromoteStageMain,
  bossHidden,
  authStatus,
  reloadEpochs,
  slotReloadTicks,
  channelOptions,
  activeSlotIndex,
  maximizedSlotIndex,
  fullscreenSlotIndex,
  miniSlotIndex,
  miniAlwaysOnTop,
  miniAudioOverride,
  onEnterMiniMode,
  onExitMiniMode,
  onToggleMiniAlwaysOnTop,
  onSwitchMiniSlot,
  onMiniToggleMute,
  onMiniChangeVolume,
  webviewPreloadPath,
  onSelectPane,
  onToggleMaximize,
  onToggleFullscreen,
  onWebviewHtmlFullscreenChange,
  onDetectedCategory,
  onBookmarkFromPane,
  getPaneNavigationGeneration,
  onChangeSplitRatios,
  onLoadUrlInPane,
  onLoadChannelInPane,
  onSelectChannelId,
  onToggleMute,
  onToggleSolo,
  onToggleMode,
  onUpdateTitle,
  onUpdatePanePrefs,
  onChangeRoomPlaybackDelay,
  onClearPane,
  onSwapPanes,
  onLoginPlatform,
  onChangeDanmakuArea,
  onChangeDanmakuOpacity,
  onChangeDanmakuFontSize,
  onChangeDanmakuSpeed,
  onChangeDanmakuMode,
  onChangeDanmakuBlockKeywords,
  onChangeDanmakuShowSuperChat,
  castTargetSlotIndex = null,
  castSuspendedSlotIndex = null,
  castTvDeviceLabel,
  castTvMetricsText,
  onOpenCastModal,
  onResumeLocalFromCast,
  onStopAllCasting,
}: SplitGridProps) {
  const gridRef = useRef<HTMLDivElement | null>(null);
  const colDividerRef = useRef<HTMLDivElement | null>(null);
  const rowDividerRef = useRef<HTMLDivElement | null>(null);
  const [draggingAxis, setDraggingAxis] = useState<'col' | 'row' | null>(null);
  const [stageTrackInset, setStageTrackInset] = useState(0);

  const isStageLayout = settings.layout === 'stage';
  const visibleCount = getVisibleSlotCount(settings);
  const dockCount = visibleCount - 1;
  const visiblePanes = settings.panes.slice(0, visibleCount);
  const isMiniActive = miniSlotIndex !== null;
  const isFullscreenActive = fullscreenSlotIndex !== null && fullscreenSlotIndex < visibleCount;

  // Built once and required by LivePane, so neither field can go missing
  // without a compile error. Defaults live here, next to the settings they
  // come from.
  const recordSettings = useMemo(
    () => ({
      qualityMode: settings.recordQualityMode ?? RECORD_QUALITY_FOLLOW,
      diskWarnGb:
        settings.recordDiskWarnGb ?? RECORD_SETTING_DEFAULTS.recordDiskWarnGb,
    }),
    [settings.recordQualityMode, settings.recordDiskWarnGb]
  );
  const effectiveMaxSlot =
    !isMiniActive &&
    !isFullscreenActive &&
    maximizedSlotIndex !== null &&
    maximizedSlotIndex < visibleCount
      ? maximizedSlotIndex
      : null;
  const canMaximize = visibleCount > 1;

  const miniSwitchablePanes = useMemo<ReadonlyArray<MiniSwitchablePaneItem>>(() => {
    if (!isMiniActive) return [];
    return visiblePanes
      .filter((p) => Boolean(p.url) && castSuspendedSlotIndex !== p.slotIndex)
      .map((p) => ({
        slotIndex: p.slotIndex,
        title: p.title,
        platform: p.platform,
      }));
  }, [isMiniActive, visiblePanes, castSuspendedSlotIndex]);

  const colRatio = Math.max(20, Math.min(80, settings.splitRatios?.col ?? (settings.layout === '1+2' ? 64 : 50)));
  const rowRatio = isStageLayout
    ? clampStageRowRatio(settings.splitRatios?.row)
    : Math.max(20, Math.min(80, settings.splitRatios?.row ?? 50));

  const ratiosRef = useRef({ col: colRatio, row: rowRatio });
  if (!draggingAxis) {
    ratiosRef.current = { col: colRatio, row: rowRatio };
  }

  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid || !isStageLayout || effectiveMaxSlot !== null) return;

    // 分隔线是滚动容器的兄弟节点，定位时扣除滚动条与两行之间的间距。
    const measure = () => setStageTrackInset(getStageTrackInset(grid));
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(grid);
    return () => observer.disconnect();
  }, [isStageLayout, effectiveMaxSlot]);

  // Drive grid tracks & divider handles directly on DOM via rAF during drag (0 React re-renders / IPC writes),
  // and commit final ratios to App state once on mouseup!
  useEffect(() => {
    if (!draggingAxis) return;
    const grid = gridRef.current;
    if (!grid) return;

    const rect = grid.getBoundingClientRect();
    const trackInset = isStageLayout ? getStageTrackInset(grid) : null;
    const rowTrackHeight = rect.height - (trackInset ?? 0);
    let rafId: number | null = null;
    let dirty = false;

    const applyDomPreview = () => {
      rafId = null;
      const { col, row } = ratiosRef.current;
      if (settings.layout === '1x2' || settings.layout === '1+2' || settings.layout === '2x2') {
        grid.style.gridTemplateColumns = `${col}fr ${100 - col}fr`;
      }
      if (isStageLayout || settings.layout === '2x1' || settings.layout === '1+2' || settings.layout === '2x2') {
        grid.style.gridTemplateRows = `${row}fr ${100 - row}fr`;
      }
      if (colDividerRef.current) {
        colDividerRef.current.style.left = `calc(${col}% - 4px)`;
      }
      if (rowDividerRef.current) {
        rowDividerRef.current.style.top = getRowDividerTop(row, trackInset);
        if (settings.layout === '1+2') {
          rowDividerRef.current.style.left = `calc(${col}% + 4px)`;
        }
      }
    };

    const handleMove = (e: MouseEvent) => {
      if (draggingAxis === 'col' && rect.width > 0) {
        const pct = ((e.clientX - rect.left) / rect.width) * 100;
        const clamped = Math.max(20, Math.min(80, Math.round(pct * 10) / 10));
        if (clamped !== ratiosRef.current.col) {
          ratiosRef.current = { ...ratiosRef.current, col: clamped };
          dirty = true;
        }
      } else if (draggingAxis === 'row' && rowTrackHeight > 0) {
        const offset = e.clientY - rect.top - (isStageLayout ? 4 : 0);
        const pct = Math.round((offset / rowTrackHeight) * 1000) / 10;
        const clamped = isStageLayout ? clampStageRowRatio(pct) : Math.max(20, Math.min(80, pct));
        if (clamped !== ratiosRef.current.row) {
          ratiosRef.current = { ...ratiosRef.current, row: clamped };
          dirty = true;
        }
      }
      if (dirty && rafId === null) {
        rafId = window.requestAnimationFrame(applyDomPreview);
      }
    };

    const handleUp = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        applyDomPreview();
      }
      setDraggingAxis(null);
      if (dirty) {
        dirty = false;
        onChangeSplitRatios({ ...ratiosRef.current });
      }
    };

    window.addEventListener('mousemove', handleMove);
    window.addEventListener('mouseup', handleUp);
    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      window.removeEventListener('mousemove', handleMove);
      window.removeEventListener('mouseup', handleUp);
    };
  }, [draggingAxis, isStageLayout, settings.layout, onChangeSplitRatios]);

  useEffect(() => {
    const grid = gridRef.current;
    if (!grid || !isStageLayout || effectiveMaxSlot !== null) return;

    const handleWheel = (e: WheelEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest('.pane-wrapper.is-stage-dock')) return;
      if (grid.scrollWidth > grid.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        grid.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    };

    // React 的委托滚轮监听是 passive，横向滚动需要在容器上取消默认行为。
    grid.addEventListener('wheel', handleWheel, { passive: false });
    return () => grid.removeEventListener('wheel', handleWheel);
  }, [isStageLayout, effectiveMaxSlot]);

  const gridStyle: CSSProperties = {};
  if (effectiveMaxSlot !== null) {
    gridStyle.gridTemplateColumns = '1fr';
    gridStyle.gridTemplateRows = '1fr';
  } else if (isStageLayout) {
    gridStyle.gridTemplateRows = `${rowRatio}fr ${100 - rowRatio}fr`;
    gridStyle.gridTemplateColumns = `repeat(${dockCount}, minmax(210px, 1fr))`;
  } else if (settings.layout === '1x2') {
    gridStyle.gridTemplateColumns = `${colRatio}fr ${100 - colRatio}fr`;
  } else if (settings.layout === '2x1') {
    gridStyle.gridTemplateRows = `${rowRatio}fr ${100 - rowRatio}fr`;
  } else if (settings.layout === '1+2') {
    gridStyle.gridTemplateColumns = `${colRatio}fr ${100 - colRatio}fr`;
    gridStyle.gridTemplateRows = `${rowRatio}fr ${100 - rowRatio}fr`;
  } else if (settings.layout === '2x2') {
    gridStyle.gridTemplateColumns = `${colRatio}fr ${100 - colRatio}fr`;
    gridStyle.gridTemplateRows = `${rowRatio}fr ${100 - rowRatio}fr`;
  }

  const showColHandle =
    !isMiniActive &&
    effectiveMaxSlot === null &&
    (settings.layout === '1x2' || settings.layout === '1+2' || settings.layout === '2x2');
  const showRowHandle =
    !isMiniActive &&
    effectiveMaxSlot === null &&
    (isStageLayout || settings.layout === '2x1' || settings.layout === '1+2' || settings.layout === '2x2');
  const rowDividerTop = getRowDividerTop(rowRatio, isStageLayout ? stageTrackInset : null);

  return (
    <main className="stage">
      <div
        ref={gridRef}
        className={`split-grid ${getLayoutClassName(settings.layout)} ${
          effectiveMaxSlot !== null ? 'has-maximized' : ''
        } ${draggingAxis ? 'is-resizing' : ''}`}
        style={gridStyle}
      >
        {/* 主副角色仅改变 CSS 位置，播放器始终按槽位顺序挂在同一父节点。 */}
        {visiblePanes.map((pane) => {
          const isSolo = settings.soloSlotIndex === pane.slotIndex;
          const authPlatform = isLivePlatform(pane.platform)
            ? pane.platform
            : pane.url
              ? detectPlatformFromUrl(pane.url)
              : null;
          const isPlatformLoggedIn = authPlatform
            ? Boolean(authStatus[authPlatform]?.loggedIn)
            : true;
          const platformReloadEpoch = authPlatform ? reloadEpochs[authPlatform] : 0;
          const isMaximized = effectiveMaxSlot === pane.slotIndex;
          const isHiddenByMaximize =
            effectiveMaxSlot !== null && effectiveMaxSlot !== pane.slotIndex;
          const isPlayerFullscreen = fullscreenSlotIndex === pane.slotIndex;
          const isHiddenByFullscreen =
            fullscreenSlotIndex !== null && fullscreenSlotIndex !== pane.slotIndex;
          const stageRole = isStageLayout ? (pane.slotIndex === stageMainSlotIndex ? 'main' : 'dock') : undefined;
          const miniPaneState = resolveMiniPaneState(pane.slotIndex, miniSlotIndex, {
            isMaximized,
            isHiddenByMaximize,
            isPlayerFullscreen,
            isHiddenByFullscreen,
            bossHidden,
            stageRole,
          });
          const audioState = resolveMiniAudioState(pane.slotIndex, settings, {
            miniSlotIndex,
            miniOverride: miniAudioOverride,
            bossHidden,
          });

          return (
            <LivePane
              // Keyed by uid, not slot: a swap moves the pane object (with its
              // uid) to another slot, and a slot-based key would remount the
              // <webview>, destroying the Chromium guest and interrupting the
              // stream. See the pane-swap webview fix.
              key={pane.uid}
              pane={pane}
              recordSettings={recordSettings}
              stageRole={stageRole}
              stageDockColumn={stageRole === 'dock' ? stageDockOrder.indexOf(pane.slotIndex) + 1 : undefined}
              onPromoteStageMain={onPromoteStageMain}
              isActive={activeSlotIndex === pane.slotIndex}
              isSolo={isSolo}
              isMaximized={isMaximized}
              canMaximize={canMaximize}
              isHiddenByMaximize={isHiddenByMaximize}
              isMiniTarget={miniPaneState.isMiniTarget}
              isHiddenByMini={miniPaneState.isHiddenByMini}
              miniAlwaysOnTop={miniAlwaysOnTop}
              miniVolumeOverride={miniPaneState.isMiniTarget ? audioState.effectiveVolume : null}
              miniSwitchablePanes={miniPaneState.isMiniTarget ? miniSwitchablePanes : undefined}
              onEnterMiniMode={onEnterMiniMode}
              onExitMiniMode={onExitMiniMode}
              onToggleMiniAlwaysOnTop={onToggleMiniAlwaysOnTop}
              onSwitchMiniSlot={onSwitchMiniSlot}
              onMiniToggleMute={onMiniToggleMute}
              onMiniChangeVolume={onMiniChangeVolume}
              isObscured={miniPaneState.isObscured}
              bossHidden={bossHidden}
              isPlayerFullscreen={isPlayerFullscreen}
              effectiveMuted={audioState.effectiveMuted}
              isPlatformLoggedIn={isPlatformLoggedIn}
              platformReloadEpoch={platformReloadEpoch}
              authStatus={authStatus}
              reloadEpochs={reloadEpochs}
              slotReloadTick={slotReloadTicks[pane.slotIndex] ?? 0}
              channelOptions={channelOptions}
              webviewPreloadPath={webviewPreloadPath}
              autoHighestQuality={settings.autoHighestQuality}
              hideGiftEffects={settings.hideGiftEffects}
              volumeNormalize={Boolean(settings.volumeNormalize)}
              danmakuEnabled={settings.danmakuEnabled}
              danmakuArea={settings.danmakuArea ?? 'half'}
              danmakuOpacity={settings.danmakuOpacity ?? 0.85}
              danmakuFontSize={settings.danmakuFontSize ?? 18}
              danmakuSpeed={settings.danmakuSpeed ?? 1}
              danmakuMode={settings.danmakuMode ?? 'scroll'}
              danmakuBlockKeywords={settings.danmakuBlockKeywords ?? []}
              danmakuShowSuperChat={settings.danmakuShowSuperChat !== false}
              onChangeDanmakuArea={onChangeDanmakuArea}
              onChangeDanmakuOpacity={onChangeDanmakuOpacity}
              onChangeDanmakuFontSize={onChangeDanmakuFontSize}
              onChangeDanmakuSpeed={onChangeDanmakuSpeed}
              onChangeDanmakuMode={onChangeDanmakuMode}
              onChangeDanmakuBlockKeywords={onChangeDanmakuBlockKeywords}
              onChangeDanmakuShowSuperChat={onChangeDanmakuShowSuperChat}
              onUpdatePanePrefs={onUpdatePanePrefs}
              roomPlaybackDelays={settings.roomPlaybackDelaySeconds}
              onChangeRoomPlaybackDelay={onChangeRoomPlaybackDelay}
              onToggleMaximize={onToggleMaximize}
              onToggleFullscreen={onToggleFullscreen}
              onWebviewHtmlFullscreenChange={onWebviewHtmlFullscreenChange}
              onDetectedCategory={onDetectedCategory}
              onBookmarkFromPane={onBookmarkFromPane}
              getPaneNavigationGeneration={getPaneNavigationGeneration}
              onSelectPane={onSelectPane}
              onLoadUrlInPane={onLoadUrlInPane}
              onLoadChannelInPane={onLoadChannelInPane}
              onSelectChannelId={onSelectChannelId}
              onToggleMute={onToggleMute}
              onToggleSolo={onToggleSolo}
              onToggleMode={onToggleMode}
              onUpdateTitle={onUpdateTitle}
              onClearPane={onClearPane}
              onSwapPanes={onSwapPanes}
              onLoginPlatform={onLoginPlatform}
              isCastTarget={castTargetSlotIndex === pane.slotIndex}
              isCastSuspended={castSuspendedSlotIndex === pane.slotIndex}
              castDeviceLabel={
                castSuspendedSlotIndex === pane.slotIndex ? castTvDeviceLabel : undefined
              }
              castMetricsText={
                castSuspendedSlotIndex === pane.slotIndex ? castTvMetricsText : undefined
              }
              onOpenCastModal={onOpenCastModal}
              onResumeLocalFromCast={onResumeLocalFromCast}
              onStopAllCasting={onStopAllCasting}
            />
          );
        })}
      </div>

      {showColHandle && (
        <div
          ref={colDividerRef}
          className={`split-divider split-divider-col ${draggingAxis === 'col' ? 'dragging' : ''}`}
          style={{ left: `calc(${colRatio}% - 4px)` }}
          onMouseDown={(e) => {
            e.preventDefault();
            setDraggingAxis('col');
          }}
          onDoubleClick={() =>
            onChangeSplitRatios({
              ...ratiosRef.current,
              col: settings.layout === '1+2' ? 64 : 50,
            })
          }
          title="左右拖拽调整分屏比例（双击还原默认）"
        />
      )}

      {showRowHandle && (
        <div
          ref={rowDividerRef}
          className={`split-divider split-divider-row ${draggingAxis === 'row' ? 'dragging' : ''}`}
          style={{
            top: rowDividerTop,
            left: settings.layout === '1+2' ? `calc(${colRatio}% + 4px)` : 0,
            right: 0,
          }}
          onMouseDown={(e) => {
            e.preventDefault();
            setDraggingAxis('row');
          }}
          onDoubleClick={() =>
            onChangeSplitRatios({ ...ratiosRef.current, row: isStageLayout ? DEFAULT_STAGE_ROW_RATIO : 50 })
          }
          title="上下拖拽调整分屏比例（双击还原默认）"
        />
      )}

      {draggingAxis && (
        <div
          className={`split-drag-shield ${draggingAxis === 'col' ? 'col-cursor' : 'row-cursor'}`}
        />
      )}
    </main>
  );
}
