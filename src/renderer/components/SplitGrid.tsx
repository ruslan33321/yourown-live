import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { LAYOUT_CONFIGS, detectPlatformFromUrl, isLivePlatform } from '../../shared/platforms';
import { slotRect } from '../../shared/pane-layout';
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
import { LivePane } from './LivePane';

interface SplitGridProps {
  settings: AppSettings;
  bossHidden: boolean;
  authStatus: AuthStatusMap;
  reloadEpochs: Record<PlatformId, number>;
  slotReloadTicks: number[];
  channelOptions: ReadonlyArray<ChannelQuickOption>;
  activeSlotIndex: number;
  maximizedSlotIndex: number | null;
  fullscreenSlotIndex: number | null;
  webviewPreloadPath: string;
  onSelectPane: (slotIndex: number) => void;
  onToggleMaximize: (slotIndex: number) => void;
  onToggleFullscreen: (slotIndex: number) => void;
  onWebviewHtmlFullscreenChange: (slotIndex: number, entering: boolean) => void;
  onDetectedCategory: (
    channelId: string,
    roomId: string,
    category?: string,
    title?: string,
    anchorName?: string,
    hostId?: string,
    detectedStatus?: DirectStreamResult['status']
  ) => void;
  onBookmarkFromPane: (channel: Channel, slotIndex?: number) => void;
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

export function SplitGrid({
  settings,
  bossHidden,
  authStatus,
  reloadEpochs,
  slotReloadTicks,
  channelOptions,
  activeSlotIndex,
  maximizedSlotIndex,
  fullscreenSlotIndex,
  webviewPreloadPath,
  onSelectPane,
  onToggleMaximize,
  onToggleFullscreen,
  onWebviewHtmlFullscreenChange,
  onDetectedCategory,
  onBookmarkFromPane,
  onChangeSplitRatios,
  onLoadUrlInPane,
  onLoadChannelInPane,
  onSelectChannelId,
  onToggleMute,
  onToggleSolo,
  onToggleMode,
  onUpdateTitle,
  onUpdatePanePrefs,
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

  const visibleCount = LAYOUT_CONFIGS[settings.layout].count;
  // 固定渲染全部分屏，DOM 顺序永不变化；位置由 slotRect 决定。
  // 关键：必须按 uid 的稳定顺序排列，不能按数组位置。
  // 互换时 handleSwapPanes 把 pane 对象（连同 uid）搬到对方的数组位置，
  // 若按数组位置渲染，同一位置上的 React key 会从 uid-A 变成 uid-B，
  // React 便会卸载重挂 —— webview 的 guest 随之重建，视频中断。
  // 按 uid 排序后，同一 uid 始终落在同一 DOM 位置，React 只更新 props。
  const renderedPanes = useMemo(
    () => [...settings.panes].sort((x, y) => x.uid.localeCompare(y.uid)),
    [settings.panes]
  );
  const effectiveMaxSlot =
    maximizedSlotIndex !== null && maximizedSlotIndex < visibleCount ? maximizedSlotIndex : null;
  const canMaximize = visibleCount > 1;

  const colRatio = Math.max(20, Math.min(80, settings.splitRatios?.col ?? (settings.layout === '1+2' ? 64 : 50)));
  const rowRatio = Math.max(20, Math.min(80, settings.splitRatios?.row ?? 50));

  const ratiosRef = useRef({ col: colRatio, row: rowRatio });
  if (!draggingAxis) {
    ratiosRef.current = { col: colRatio, row: rowRatio };
  }

  // Drive grid tracks & divider handles directly on DOM via rAF during drag (0 React re-renders / IPC writes),
  // and commit final ratios to App state once on mouseup!
  useEffect(() => {
    if (!draggingAxis) return;
    const grid = gridRef.current;
    if (!grid) return;

    const rect = grid.getBoundingClientRect();
    let rafId: number | null = null;
    let dirty = false;

    const applyDomPreview = () => {
      rafId = null;
      const { col, row } = ratiosRef.current;
      // 位置不再来自 grid 轨道，改为直接写每个分屏的 inline style（仍不触发 React 重渲染）。
      grid.querySelectorAll<HTMLElement>('[data-pane-slot]').forEach((node) => {
        const slot = Number(node.dataset.paneSlot);
        const rect = slotRect(settings.layout, slot, col, row);
        if (!rect) return;
        node.style.left = rect.left;
        node.style.top = rect.top;
        node.style.width = rect.width;
        node.style.height = rect.height;
      });
      if (colDividerRef.current) {
        colDividerRef.current.style.left = `calc(${col}% - 4px)`;
      }
      if (rowDividerRef.current) {
        rowDividerRef.current.style.top = `calc(${row}% - 4px)`;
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
      } else if (draggingAxis === 'row' && rect.height > 0) {
        const pct = ((e.clientY - rect.top) / rect.height) * 100;
        const clamped = Math.max(20, Math.min(80, Math.round(pct * 10) / 10));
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
        rafId = null;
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
  }, [draggingAxis, settings.layout, onChangeSplitRatios]);

  // 分屏位置完全由 slotRect 决定，不再使用 grid-template。
  const gridStyle: CSSProperties = {};
  const rectFor = (slotIndex: number) => {
    if (effectiveMaxSlot !== null) {
      return effectiveMaxSlot === slotIndex
        ? { left: '0%', top: '0%', width: '100%', height: '100%' }
        : null;
    }
    return slotRect(settings.layout, slotIndex, colRatio, rowRatio);
  };

  const showColHandle =
    effectiveMaxSlot === null &&
    (settings.layout === '1x2' || settings.layout === '1+2' || settings.layout === '2x2');
  const showRowHandle =
    effectiveMaxSlot === null &&
    (settings.layout === '2x1' || settings.layout === '1+2' || settings.layout === '2x2');

  return (
    <main className="stage">
      <div
        ref={gridRef}
        className={`split-grid ${getLayoutClassName(settings.layout)} ${
          effectiveMaxSlot !== null ? 'has-maximized' : ''
        } ${draggingAxis ? 'is-resizing' : ''}`}
        style={gridStyle}
      >
        {renderedPanes.map((pane) => {
          const isSolo = settings.soloSlotIndex === pane.slotIndex;
          const effectiveMuted =
            settings.globalMuted ||
            (settings.soloSlotIndex !== null
              ? settings.soloSlotIndex !== pane.slotIndex
              : pane.muted);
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
          const paneRect = rectFor(pane.slotIndex);
          const isLayoutHidden = paneRect === null;
          const isObscured =
            bossHidden || isHiddenByMaximize || isHiddenByFullscreen || isLayoutHidden;

          return (
            <LivePane
              key={pane.uid}
              pane={pane}
              isActive={activeSlotIndex === pane.slotIndex}
              isSolo={isSolo}
              isMaximized={isMaximized}
              canMaximize={canMaximize}
              isHiddenByMaximize={isHiddenByMaximize}
              isObscured={isObscured}
              layoutRect={paneRect}
              bossHidden={bossHidden}
              isPlayerFullscreen={isPlayerFullscreen}
              effectiveMuted={effectiveMuted}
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
              recordQualityMode={settings.recordQualityMode}
              onUpdatePanePrefs={onUpdatePanePrefs}
              onToggleMaximize={onToggleMaximize}
              onToggleFullscreen={onToggleFullscreen}
              onWebviewHtmlFullscreenChange={onWebviewHtmlFullscreenChange}
              onDetectedCategory={onDetectedCategory}
              onBookmarkFromPane={onBookmarkFromPane}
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
            style={
              settings.layout === '1+2'
                ? { top: `calc(${rowRatio}% - 4px)`, left: `calc(${colRatio}% + 4px)`, right: 0 }
                : { top: `calc(${rowRatio}% - 4px)`, left: 0, right: 0 }
            }
            onMouseDown={(e) => {
              e.preventDefault();
              setDraggingAxis('row');
            }}
            onDoubleClick={() =>
              onChangeSplitRatios({ ...ratiosRef.current, row: 50 })
            }
            title="上下拖拽调整分屏比例（双击还原默认）"
          />
        )}

        {draggingAxis && (
          <div
            className={`split-drag-shield ${draggingAxis === 'col' ? 'col-cursor' : 'row-cursor'}`}
          />
        )}
      </div>
    </main>
  );
}
