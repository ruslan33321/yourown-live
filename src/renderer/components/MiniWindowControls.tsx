import { useEffect, useState } from 'react';
import {
  ArrowLeftRight,
  PictureInPicture2,
  Pin,
  PinOff,
  RefreshCw,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { getChannelPlatformMeta } from '../../shared/platforms';
import { resolveMiniControlDensity } from '../../shared/mini-window';
import type { ChannelPlatform } from '../../shared/types';

export interface MiniSwitchablePaneItem {
  slotIndex: number;
  title: string;
  platform: ChannelPlatform | null;
}

interface WindowControlsOverlayLike extends EventTarget {
  visible?: boolean;
  getTitlebarAreaRect?: () => DOMRect;
}

function measureTitlebarRightInset(): number {
  if (typeof window === 'undefined') return 0;
  if (window.livehub?.platform === 'darwin') return 0;
  const nav = navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlayLike };
  const overlay = nav.windowControlsOverlay;
  if (overlay && typeof overlay.getTitlebarAreaRect === 'function') {
    try {
      const rect = overlay.getTitlebarAreaRect();
      if (rect && Number.isFinite(rect.width) && rect.width > 0 && window.innerWidth > 0) {
        const inset = Math.max(0, Math.round(window.innerWidth - (rect.x + rect.width)));
        if (inset > 0 && inset < window.innerWidth * 0.6) {
          return inset;
        }
      }
    } catch {
      // Fallback below
    }
  }
  return 96;
}

export function useMiniTitlebarRightInset(): number {
  const [inset, setInset] = useState<number>(() => measureTitlebarRightInset());

  useEffect(() => {
    const update = () => setInset(measureTitlebarRightInset());
    update();
    const nav = navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlayLike };
    const overlay = nav.windowControlsOverlay;
    overlay?.addEventListener?.('geometrychange', update);
    window.addEventListener('resize', update);
    return () => {
      overlay?.removeEventListener?.('geometrychange', update);
      window.removeEventListener('resize', update);
    };
  }, []);

  return inset;
}

interface MiniWindowControlsProps {
  variant: 'direct' | 'web';
  width: number;
  title: string;
  platform: ChannelPlatform | null;
  alwaysOnTop: boolean;
  idleHidden?: boolean;
  muted?: boolean;
  switchablePanes?: ReadonlyArray<MiniSwitchablePaneItem>;
  currentSlotIndex: number;
  onExitMiniMode: () => void;
  onToggleAlwaysOnTop: () => void;
  onToggleMute?: () => void;
  onReload?: () => void;
  onSwitchSlot?: (slotIndex: number) => void;
  onControlsHoverChange?: (hovered: boolean) => void;
}

export function MiniWindowControls({
  variant,
  width,
  title,
  platform,
  alwaysOnTop,
  idleHidden = false,
  muted = false,
  switchablePanes = [],
  currentSlotIndex,
  onExitMiniMode,
  onToggleAlwaysOnTop,
  onToggleMute,
  onReload,
  onSwitchSlot,
  onControlsHoverChange,
}: MiniWindowControlsProps) {
  const rightInset = useMiniTitlebarRightInset();
  const density = resolveMiniControlDensity(width);
  const platformMeta = platform ? getChannelPlatformMeta(platform) : null;
  const [switcherOpen, setSwitcherOpen] = useState(false);

  const hasOtherPanes = switchablePanes.length > 1;
  const showPin = variant === 'web' || density !== 'compact';
  const showTitle = density === 'wide';

  return (
    <div
      className={`mini-top-bar ${variant === 'web' ? 'is-docked' : 'is-floating'} ${
        idleHidden && variant === 'direct' && !switcherOpen ? 'is-idle' : ''
      }`}
      style={{ paddingRight: `${rightInset + 8}px` }}
      onMouseEnter={() => onControlsHoverChange?.(true)}
      onMouseLeave={() => {
        onControlsHoverChange?.(false);
        setSwitcherOpen(false);
      }}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <div className="mini-top-left">
        <button
          type="button"
          className="mini-ctrl-btn is-return"
          onClick={onExitMiniMode}
          title="返回主窗口 (P / Esc)"
          aria-label="返回主窗口"
        >
          <PictureInPicture2 size={13} />
          {density === 'wide' && <span>主窗口</span>}
        </button>

        {showPin && (
          <button
            type="button"
            className={`mini-ctrl-btn ${alwaysOnTop ? 'is-active' : ''}`}
            onClick={onToggleAlwaysOnTop}
            title={alwaysOnTop ? '取消小窗置顶' : '开启小窗置顶'}
            aria-label={alwaysOnTop ? '取消小窗置顶' : '开启小窗置顶'}
            aria-pressed={alwaysOnTop}
          >
            {alwaysOnTop ? <Pin size={12} /> : <PinOff size={12} />}
          </button>
        )}

        {variant === 'web' && onToggleMute && (
          <button
            type="button"
            className={`mini-ctrl-btn ${muted ? 'is-danger' : ''}`}
            onClick={onToggleMute}
            title={muted ? '取消静音 (M)' : '静音 (M)'}
            aria-label={muted ? '取消静音' : '静音'}
          >
            {muted ? <VolumeX size={12} /> : <Volume2 size={12} />}
          </button>
        )}

        {variant === 'web' && onReload && (
          <button
            type="button"
            className="mini-ctrl-btn"
            onClick={onReload}
            title="刷新页面 (R)"
            aria-label="刷新页面"
          >
            <RefreshCw size={12} />
          </button>
        )}

        {variant === 'web' && hasOtherPanes && onSwitchSlot && (
          <div className="mini-switcher-wrap">
            <button
              type="button"
              className={`mini-ctrl-btn ${switcherOpen ? 'is-active' : ''}`}
              onClick={() => setSwitcherOpen((v) => !v)}
              title="切换其他已打开画面"
              aria-label="切换其他已打开画面"
              aria-expanded={switcherOpen}
            >
              <ArrowLeftRight size={12} />
            </button>
            {switcherOpen && (
              <div className="mini-popover-menu is-top" role="menu">
                {switchablePanes.map((item) => {
                  const meta = item.platform ? getChannelPlatformMeta(item.platform) : null;
                  const active = item.slotIndex === currentSlotIndex;
                  return (
                    <button
                      key={item.slotIndex}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      className={`mini-popover-item ${active ? 'is-active' : ''}`}
                      onClick={() => {
                        setSwitcherOpen(false);
                        onSwitchSlot(item.slotIndex);
                      }}
                    >
                      {meta && <span style={{ color: meta.color }}>{meta.shortName}</span>}
                      <span className="mini-popover-item-title">{item.title}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {showTitle && (
          <div className="mini-top-title-wrap" title={title}>
            {platformMeta && (
              <span
                className="mini-platform-tag"
                style={{ color: platformMeta.color, background: platformMeta.bgTint }}
              >
                {platformMeta.shortName}
              </span>
            )}
            <span className="mini-top-title">{title}</span>
          </div>
        )}
      </div>

      {variant === 'direct' && <span className="mini-drag-handle-pill" aria-hidden="true" />}
    </div>
  );
}
