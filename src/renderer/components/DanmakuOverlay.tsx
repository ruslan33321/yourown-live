import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Globe, KeyRound, Send } from 'lucide-react';
import {
  clampDanmakuFontSize,
  clampDanmakuSpeed,
  computeDanmakuBaseSpeed,
  computeDanmakuLineHeight,
  computeDanmakuMaxLanes,
  computeEffectiveDanmakuFontSize,
  reflowBulletsOnResize,
  stabilizeDanmakuLanes,
} from '../../shared/danmaku-layout';
import { resolveMiniDanmakuArea } from '../../shared/mini-window';
import {
  PLATFORMS,
  getDirectDanmakuMaxLength,
  supportsDirectDanmaku,
  supportsDirectDanmakuSend,
} from '../../shared/platforms';
import {
  buildSuperChatProjectionText, canDisplaySuperChatProjection, resolveSuperChatPalette,
  updateSuperChatProjectionState, type SuperChatProjectionState,
} from '../../shared/superchat';
import type {
  DanmakuArea,
  DanmakuMessage,
  DanmakuMode,
  PlatformId,
  SendDanmakuResult,
  SuperChatEvent,
} from '../../shared/types';
import { subscribeSlotSuperChat } from './SuperChatPanel';
import type { PlaybackDanmakuQueue } from '../../shared/playback-danmaku-queue';

interface CachedSprite {
  key: string;
  canvas: HTMLCanvasElement;
  textWidth: number;
  w: number;
  h: number;
  font: number;
  dpr: number;
  refs: number;
  inCache: boolean;
}

interface CanvasBullet {
  id: string;
  scId?: string;
  text: string;
  repeatText?: string;
  color: string;
  isSelf?: boolean;
  lane: number;
  x: number;
  width: number;
  speedPxPerSec: number;
  sprite: CachedSprite | null;
}

interface DanmakuHit {
  text: string;
  scId?: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface DanmakuSelection {
  text: string;
  scId?: string;
  x: number;
  y: number;
  chatRight?: number;
  keyboard: boolean;
}

export type DanmakuSendState = 'idle' | 'sending' | 'cooldown';

export type DanmakuBatchSubscriber = (
  slotIndex: number,
  listener: (msgs: DanmakuMessage[]) => void
) => () => void;

interface DanmakuOverlayProps {
  playerRef: RefObject<HTMLDivElement | null>;
  slotIndex: number;
  platform?: PlatformId;
  isPlatformLoggedIn?: boolean;
  streamKey?: string;
  enabled: boolean;
  paused: boolean;
  isObscured?: boolean;
  isPriorityPane?: boolean;
  area?: DanmakuArea;
  opacity?: number;
  fontSize?: number;
  fontScale?: number;
  speed?: number;
  mode?: DanmakuMode;
  blockKeywords?: string[];
  showSuperChat?: boolean;
  subscribeBatch?: DanmakuBatchSubscriber;
  subscribeSuperChat?: (slotIndex: number, listener: (ev: SuperChatEvent) => void) => () => void;
  touchLocked?: boolean;
  miniMode?: boolean;
  superChatResyncToken?: number;
  loginHint?: string;
  delayQueue?: PlaybackDanmakuQueue;
  deliveryRoomKey?: string;
  sendState: DanmakuSendState;
  onSendDanmaku?: (text: string) => Promise<SendDanmakuResult>;
  onLoginPlatform?: (platform: PlatformId) => void;
  onSwitchToWebMode?: () => void;
}

const AREA_RATIO: Record<DanmakuArea, number> = {
  third: 0.34,
  half: 0.52,
  full: 0.9,
};

const MAX_CANVAS_BULLETS = 160;
const MAX_CHAT_MESSAGES = 45;
const MAX_SPRITE_CACHE = 192;
const MAX_CANVAS_POOL = 48;
const SELF_DANMAKU_BORDER = '#c2c0ff';

// Canvas doesn't inherit CSS fonts. Read the UI stack once for both measurement and drawing.
let danmakuFontFamily: string | undefined;
function canvasFont(size: number): string {
  danmakuFontFamily ??= getComputedStyle(document.documentElement).fontFamily;
  return `600 ${size}px ${danmakuFontFamily}`;
}

// Shared recycled offscreen canvas pool (zeroed to 0x0 while idle so Skia GPU textures are freed immediately)
const recycledCanvasPool: HTMLCanvasElement[] = [];

function acquireOffscreenCanvas(): HTMLCanvasElement {
  return recycledCanvasPool.pop() ?? document.createElement('canvas');
}

function recycleOffscreenCanvas(canvas: HTMLCanvasElement): void {
  // Immediately release backing GPU/Skia texture memory instead of waiting for V8 GC
  canvas.width = 0;
  canvas.height = 0;
  if (recycledCanvasPool.length < MAX_CANVAS_POOL) {
    recycledCanvasPool.push(canvas);
  }
}

// Singleton O(1) slot dispatcher so 4 panes share 1 IPC listener and never scan other slots' messages
const slotBatchListeners = new Map<number, (msgs: DanmakuMessage[]) => void>();
let sharedBatchUnsub: (() => void) | null = null;

function subscribeSlotDanmaku(
  slotIndex: number,
  listener: (msgs: DanmakuMessage[]) => void
): () => void {
  slotBatchListeners.set(slotIndex, listener);
  if (!sharedBatchUnsub && typeof window.livehub?.onDanmakuBatch === 'function') {
    sharedBatchUnsub = window.livehub.onDanmakuBatch((batch) => {
      if (slotBatchListeners.size === 0 || batch.length === 0) return;
      const bySlot = new Map<number, DanmakuMessage[]>();
      for (let i = 0; i < batch.length; i++) {
        const msg = batch[i];
        if (!slotBatchListeners.has(msg.slotIndex)) continue;
        let arr = bySlot.get(msg.slotIndex);
        if (!arr) {
          arr = [];
          bySlot.set(msg.slotIndex, arr);
        }
        arr.push(msg);
      }
      for (const [sIdx, msgs] of bySlot.entries()) {
        slotBatchListeners.get(sIdx)?.(msgs);
      }
    });
  }

  return () => {
    if (slotBatchListeners.get(slotIndex) === listener) {
      slotBatchListeners.delete(slotIndex);
    }
    if (slotBatchListeners.size === 0 && sharedBatchUnsub) {
      sharedBatchUnsub();
      sharedBatchUnsub = null;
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

function renderSpriteToCanvas(
  off: HTMLCanvasElement,
  text: string,
  color: string,
  textWidth: number,
  effFont: number,
  dpr: number
): { w: number; h: number } | null {
  const lineWidth = Math.max(2.2, effFont * 0.14);
  const padX = Math.ceil(lineWidth) + 2;
  const padY = Math.ceil(lineWidth) + 2;
  const logicalW = Math.max(4, Math.ceil(textWidth + padX * 2));
  const logicalH = Math.max(4, Math.ceil(effFont * 1.35 + padY * 2));

  off.width = Math.ceil(logicalW * dpr);
  off.height = Math.ceil(logicalH * dpr);
  const octx = off.getContext('2d');
  if (!octx) return null;

  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.font = canvasFont(effFont);
  octx.textBaseline = 'top';
  octx.lineJoin = 'round';
  octx.lineWidth = lineWidth;
  octx.strokeStyle = 'rgba(0, 0, 0, 0.84)';
  octx.strokeText(text, padX, padY);
  octx.fillStyle = color;
  octx.fillText(text, padX, padY);

  return { w: logicalW, h: logicalH };
}

export const DanmakuOverlay = memo(function DanmakuOverlay({
  playerRef,
  slotIndex,
  platform,
  isPlatformLoggedIn = false,
  streamKey = '',
  enabled,
  paused,
  isObscured = false,
  isPriorityPane = true,
  area = 'half',
  opacity = 0.85,
  fontSize = 18,
  fontScale,
  speed = 1,
  mode = 'scroll',
  blockKeywords = [],
  showSuperChat = true,
  subscribeBatch,
  subscribeSuperChat,
  touchLocked = false,
  miniMode = false,
  superChatResyncToken,
  loginHint,
  delayQueue,
  deliveryRoomKey,
  sendState,
  onSendDanmaku,
  onLoginPlatform,
  onSwitchToWebMode,
}: DanmakuOverlayProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const bulletsRef = useRef<CanvasBullet[]>([]);
  const drawnHitsRef = useRef<DanmakuHit[]>([]);
  const spriteCacheRef = useRef<Map<string, CachedSprite>>(new Map());
  const seenIdsRef = useRef<Set<string>>(new Set());
  const scProjectionRef = useRef<SuperChatProjectionState>({ revokedIds: new Set(), resyncVersion: 0 });
  const rafRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number>(0);
  const needsRedrawRef = useRef<boolean>(false);
  const sizeRef = useRef<{ w: number; h: number; dpr: number }>({ w: 0, h: 0, dpr: 1 });
  const bulletLayoutSizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const [chatHovered, setChatHovered] = useState(false);
  const [chatMessages, setChatMessages] = useState<DanmakuMessage[]>([]);
  const [chatInput, setChatInput] = useState('');
  const chatInputRef = useRef<HTMLInputElement | null>(null);
  const [selection, setSelection] = useState<DanmakuSelection | null>(null);
  const [repeatFailure, setRepeatFailure] = useState<{ selection: DanmakuSelection; message: string } | null>(null);
  const repeatPopoverRef = useRef<HTMLDivElement | null>(null);
  const canDirectSend = supportsDirectDanmakuSend(platform);
  const canRepeat = Boolean(canDirectSend && onSendDanmaku && !touchLocked && !miniMode);
  const lastSuperChatResync = useRef(superChatResyncToken);
  const canSubscribeSuperChat = Boolean(subscribeSuperChat || !subscribeBatch);
  const scBindingKey = deliveryRoomKey ?? streamKey;
  const maxLength = getDirectDanmakuMaxLength(platform);

  const safeOpacity = Math.max(0.15, Math.min(1, Number.isFinite(opacity) ? opacity : 0.85));
  const explicitFontScale =
    typeof fontScale === 'number' && Number.isFinite(fontScale)
      ? Math.max(0.75, Math.min(2.6, fontScale))
      : undefined;
  const baseFont = clampDanmakuFontSize(fontSize);
  const safeFontSize = Math.max(12, Math.min(64, Math.round(baseFont * (explicitFontScale ?? 1))));
  const safeSpeed = clampDanmakuSpeed(speed);
  const effectiveArea = resolveMiniDanmakuArea(area, miniMode);
  const areaRatio = AREA_RATIO[effectiveArea] ?? AREA_RATIO.half;

  const matchers = useMemo(() => compileMatchers(blockKeywords), [blockKeywords]);
  const matchersRef = useRef(matchers);
  matchersRef.current = matchers;

  const styleRef = useRef({
    safeOpacity,
    baseFont,
    explicitFontScale,
    safeFontSize,
    safeSpeed,
    areaRatio,
    paused,
    enabled,
    mode,
    isObscured,
    isPriorityPane,
    canRepeat,
    showSuperChat,
  });
  styleRef.current = {
    safeOpacity,
    baseFont,
    explicitFontScale,
    safeFontSize,
    safeSpeed,
    areaRatio,
    paused,
    enabled,
    mode,
    isObscured,
    isPriorityPane,
    canRepeat,
    showSuperChat,
  };

  const releaseSpriteRef = (sprite: CachedSprite | null) => {
    if (!sprite) return;
    sprite.refs -= 1;
    if (sprite.refs <= 0 && !sprite.inCache) {
      recycleOffscreenCanvas(sprite.canvas);
    }
  };

  const acquireSprite = (
    measureCtx: CanvasRenderingContext2D,
    text: string,
    color: string,
    effFont: number,
    dpr: number,
    knownTextWidth?: number
  ): CachedSprite | null => {
    const cache = spriteCacheRef.current;
    const key = `${effFont}|${dpr}|${color}|${text}`;
    const hit = cache.get(key);
    if (hit) {
      // Promote to MRU in O(1)
      cache.delete(key);
      cache.set(key, hit);
      hit.refs += 1;
      return hit;
    }

    const textWidth =
      knownTextWidth ??
      (() => {
        measureCtx.font = canvasFont(effFont);
        return Math.ceil(measureCtx.measureText(text).width);
      })();

    const off = acquireOffscreenCanvas();
    const dims = renderSpriteToCanvas(off, text, color, textWidth, effFont, dpr);
    if (!dims) {
      recycleOffscreenCanvas(off);
      return null;
    }

    const created: CachedSprite = {
      key,
      canvas: off,
      textWidth,
      w: dims.w,
      h: dims.h,
      font: effFont,
      dpr,
      refs: 1,
      inCache: true,
    };
    cache.set(key, created);

    while (cache.size > MAX_SPRITE_CACHE) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (evicted) {
        evicted.inCache = false;
        if (evicted.refs <= 0) {
          recycleOffscreenCanvas(evicted.canvas);
        }
      }
    }

    return created;
  };

  const clearAllBulletsAndSprites = () => {
    const list = bulletsRef.current;
    for (let i = 0; i < list.length; i++) {
      const sp = list[i].sprite;
      list[i].sprite = null;
      releaseSpriteRef(sp);
    }
    bulletsRef.current = [];
    drawnHitsRef.current.length = 0;
    bulletLayoutSizeRef.current = { w: 0, h: 0 };

    const cache = spriteCacheRef.current;
    for (const entry of cache.values()) {
      entry.inCache = false;
      if (entry.refs <= 0) {
        recycleOffscreenCanvas(entry.canvas);
      }
    }
    cache.clear();
  };

  const computeEffectiveFontSize = (
    width: number,
    rawBaseFont: number,
    rawExplicitScale?: number
  ) => computeEffectiveDanmakuFontSize(width, rawBaseFont, rawExplicitScale);

  // Clear stale bullets, cached sprites, mini-chat & seen IDs when switching to a different room/stream
  useEffect(() => {
    scProjectionRef.current = { revokedIds: new Set(), resyncVersion: 0 };
  }, [slotIndex, scBindingKey]);

  useEffect(() => {
    clearAllBulletsAndSprites();
    seenIdsRef.current.clear();
    setChatMessages([]);
    setChatInput('');
    const canvas = canvasRef.current;
    if (canvas) {
      const ctx = canvas.getContext('2d');
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
    }
  }, [slotIndex, streamKey, delayQueue, deliveryRoomKey]);

  useEffect(() => {
    return () => clearAllBulletsAndSprites();
  }, []);

  // Clear visible bullets & sprites when danmaku is toggled off (without forgetting already-seen message IDs)
  useEffect(() => {
    if (enabled) return;
    clearAllBulletsAndSprites();
    setChatMessages([]);
    const canvas = canvasRef.current;
    if (canvas) {
      const ctx = canvas.getContext('2d');
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
    }
  }, [enabled]);

  // Release in-flight scroll bullets & offscreen sprites when switching away from scroll mode to mini-chat
  useEffect(() => {
    if (mode === 'scroll') return;
    clearAllBulletsAndSprites();
  }, [mode]);

  // ResizeObserver for high-DPI canvas sizing (always sync actual DOM canvas.width/height on remount!)
  useEffect(() => {
    if (!enabled || mode !== 'scroll') {
      sizeRef.current = { w: 0, h: 0, dpr: 1 };
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;

    const updateSize = () => {
      const rect = canvas.getBoundingClientRect();
      const rawW = Math.floor(rect.width);
      const rawH = Math.floor(rect.height);
      // Ignore 0x0 measurements when pane is hidden via display:none during sibling pane maximize/fullscreen
      if (rawW <= 0 || rawH <= 0) {
        return;
      }
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = rawW;
      const h = rawH;
      const targetW = Math.floor(w * dpr);
      const targetH = Math.floor(h * dpr);
      if (
        sizeRef.current.w !== w ||
        sizeRef.current.h !== h ||
        sizeRef.current.dpr !== dpr ||
        canvas.width !== targetW ||
        canvas.height !== targetH
      ) {
        const prevW = bulletLayoutSizeRef.current.w || sizeRef.current.w;
        const prevH = bulletLayoutSizeRef.current.h || sizeRef.current.h;
        sizeRef.current = { w, h, dpr };
        bulletLayoutSizeRef.current = { w, h };
        drawnHitsRef.current.length = 0;
        canvas.width = targetW;
        canvas.height = targetH;

        if (bulletsRef.current.length > 0 && (prevW !== w || prevH !== h)) {
          const cfg = styleRef.current;
          const prevEffFont =
            prevW > 0
              ? computeEffectiveFontSize(prevW, cfg.baseFont, cfg.explicitFontScale)
              : computeEffectiveFontSize(w, cfg.baseFont, cfg.explicitFontScale);
          const nextEffFont = computeEffectiveFontSize(w, cfg.baseFont, cfg.explicitFontScale);
          const measureCtx = canvas.getContext('2d');
          if (measureCtx) {
            measureCtx.font = canvasFont(nextEffFont);
          }
          const { kept, dropped } = reflowBulletsOnResize(
            bulletsRef.current,
            prevW,
            w,
            h,
            prevEffFont,
            nextEffFont,
            measureCtx
              ? (b, fontPx) => {
                  const hit = spriteCacheRef.current.get(`${fontPx}|${dpr}|${b.color}|${b.text}`);
                  return hit ? hit.textWidth : Math.ceil(measureCtx.measureText(b.text).width);
                }
              : undefined
          );
          for (let i = 0; i < dropped.length; i++) {
            const sp = dropped[i].sprite;
            dropped[i].sprite = null;
            releaseSpriteRef(sp);
          }
          bulletsRef.current = kept;
        }

        if (bulletsRef.current.length > 0 && !document.hidden && !styleRef.current.isObscured) {
          needsRedrawRef.current = true;
          ensureLoop.current();
        }
      }
    };

    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(canvas);
    return () => {
      ro.disconnect();
      sizeRef.current = { w: 0, h: 0, dpr: 1 };
    };
  }, [enabled, mode]);

  // Start / drive requestAnimationFrame rendering loop for Canvas mode (VSync-divisible FPS cap + LRU sprites)
  const ensureLoop = useRef<() => void>(() => {});
  ensureLoop.current = () => {
    if (rafRef.current !== null) return;
    if (document.hidden || styleRef.current.isObscured) return;
    lastFrameRef.current = 0;

    const tick = (now: number) => {
      const cfg = styleRef.current;
      const canvas = canvasRef.current;
      if (!canvas || !cfg.enabled || cfg.mode !== 'scroll' || document.hidden || cfg.isObscured) {
        rafRef.current = null;
        return;
      }

      const list = bulletsRef.current;
      if (list.length === 0) {
        drawnHitsRef.current.length = 0;
        if (needsRedrawRef.current) {
          const { w, h, dpr } = sizeRef.current;
          const ctx = canvas.getContext('2d');
          if (ctx && w > 0 && h > 0) {
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, w, h);
            needsRedrawRef.current = false;
          }
        }
        rafRef.current = null;
        return;
      }

      // Smart VSync-aligned FPS cap for 120Hz/144Hz/165Hz/240Hz monitors:
      // - Priority pane (13ms): 60Hz->60fps, 120Hz->60fps, 144Hz->72fps, 240Hz->60fps
      // - Secondary sub-pane (22ms): 60Hz->30fps, 120Hz->40fps, 144Hz->36fps, 240Hz->40fps
      const minIntervalMs = cfg.isPriorityPane ? 13 : 22;
      if (
        !needsRedrawRef.current &&
        lastFrameRef.current > 0 &&
        now - lastFrameRef.current < minIntervalMs
      ) {
        if (!cfg.paused) {
          rafRef.current = window.requestAnimationFrame(tick);
        } else {
          rafRef.current = null;
        }
        return;
      }
      needsRedrawRef.current = false;

      const dt =
        lastFrameRef.current > 0
          ? Math.min(0.08, Math.max(0, (now - lastFrameRef.current) / 1000))
          : 0.016;
      lastFrameRef.current = now;

      const { w, h, dpr } = sizeRef.current;
      const ctx = canvas.getContext('2d');
      if (!ctx || w <= 0 || h <= 0) {
        rafRef.current = null;
        return;
      }

      const effFont = computeEffectiveFontSize(w, cfg.baseFont, cfg.explicitFontScale);
      const lineHeight = computeDanmakuLineHeight(effFont);
      const maxLanes = computeDanmakuMaxLanes(h, effFont);

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      ctx.globalAlpha = cfg.safeOpacity;
      const padOffset = Math.ceil(Math.max(2.2, effFont * 0.14)) + 2;

      const candidates: CanvasBullet[] = [];
      let anySpriteFontChanged = false;

      for (let i = 0; i < list.length; i++) {
        const b = list[i];
        if (!cfg.paused) {
          b.x -= b.speedPxPerSec * cfg.safeSpeed * dt;
        }
        if (b.x + b.width < -12 || b.lane >= maxLanes) {
          const oldSp = b.sprite;
          b.sprite = null;
          releaseSpriteRef(oldSp);
          continue;
        }

        // Rebuild cached sprite only if font size or DPR changed (e.g. pane resized or fontSize slider moved)
        if (!b.sprite || b.sprite.font !== effFont || b.sprite.dpr !== dpr) {
          const prevSp = b.sprite;
          const fontChanged = Boolean(prevSp && prevSp.font !== effFont);
          const nextSp = acquireSprite(ctx, b.text, b.color, effFont, dpr);
          b.sprite = nextSp;
          if (nextSp) {
            b.width = nextSp.textWidth;
            if (fontChanged) {
              b.speedPxPerSec = computeDanmakuBaseSpeed(w, nextSp.textWidth, effFont);
              anySpriteFontChanged = true;
            }
          }
          releaseSpriteRef(prevSp);
        }

        candidates.push(b);
      }

      let alive = candidates;
      if (anySpriteFontChanged && candidates.length > 1) {
        const stabilized = stabilizeDanmakuLanes(candidates, w, h, effFont);
        for (let i = 0; i < stabilized.dropped.length; i++) {
          const oldSp = stabilized.dropped[i].sprite;
          stabilized.dropped[i].sprite = null;
          releaseSpriteRef(oldSp);
        }
        alive = stabilized.kept;
      }

      const hits = cfg.canRepeat ? drawnHitsRef.current : null;
      const hitHeight = Math.min(lineHeight, Math.ceil(effFont * 1.35));
      let hitCount = 0;
      for (let i = 0; i < alive.length; i++) {
        const b = alive[i];
        const y = 8 + b.lane * lineHeight;
        if (b.sprite) {
          const drawX = Math.round(b.x - padOffset);
          const drawY = Math.round(y - padOffset);
          const textX = drawX + padOffset;
          const textY = drawY + padOffset;
          ctx.drawImage(
            b.sprite.canvas,
            0,
            0,
            b.sprite.canvas.width,
            b.sprite.canvas.height,
            drawX,
            drawY,
            b.sprite.w,
            b.sprite.h
          );
          if (b.isSelf) {
            ctx.strokeStyle = SELF_DANMAKU_BORDER;
            ctx.lineWidth = 1.5;
            ctx.strokeRect(textX - 3, textY - 2, b.width + 6, hitHeight + 4);
          }
          // 复用上一帧的命中记录，坐标与实际绘制位置保持一致。
          if (hits && b.x < w && b.x + b.width > 0) {
            const hit = hits[hitCount] ??= { text: '', left: 0, right: 0, top: 0, bottom: 0 };
            hitCount += 1;
            hit.text = b.repeatText ?? b.text;
            hit.scId = b.scId;
            hit.left = textX;
            hit.right = hit.left + b.width;
            hit.top = textY;
            hit.bottom = hit.top + hitHeight;
          }
        }
      }
      drawnHitsRef.current.length = hitCount;

      bulletsRef.current = alive;
      if (alive.length > 0 && !cfg.paused) {
        rafRef.current = window.requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
      }
    };

    rafRef.current = window.requestAnimationFrame(tick);
  };

  // Re-trigger render when unpaused, visibility restored, or style changes; stop rAF immediately when hidden
  useEffect(() => {
    if (!enabled || mode !== 'scroll' || isObscured) {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      return;
    }

    const handleVisibility = () => {
      if (document.hidden) {
        if (rafRef.current !== null) {
          window.cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
      } else if (needsRedrawRef.current || (bulletsRef.current.length > 0 && !styleRef.current.paused)) {
        ensureLoop.current();
      }
    };

    if (!document.hidden && (bulletsRef.current.length > 0 || needsRedrawRef.current)) {
      needsRedrawRef.current = true;
      ensureLoop.current();
    }
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [
    enabled,
    mode,
    paused,
    isObscured,
    safeOpacity,
    baseFont,
    explicitFontScale,
    safeFontSize,
    safeSpeed,
    area,
    canRepeat,
  ]);

  // Subscribe via singleton O(1) slot dispatcher (or custom WebSocket subscriber on TV receiver)
  useEffect(() => {
    if (!enabled) return;

    const subscribeFn = subscribeBatch ?? subscribeSlotDanmaku;
    let active = true;
    const displayBatch = (slotBatch: DanmakuMessage[], scVersion: number) => {
      if (!active) return;
      const cfg = styleRef.current;
      if (!cfg.enabled || cfg.paused) return;

      const activeMatchers = matchersRef.current;
      const filtered: DanmakuMessage[] = [];
      for (let i = 0; i < slotBatch.length; i++) {
        const msg = slotBatch[i];
        if (!msg.text || seenIdsRef.current.has(msg.id)) continue;
        seenIdsRef.current.add(msg.id);
        if (msg.superChat && (!cfg.showSuperChat ||
            !canDisplaySuperChatProjection(scProjectionRef.current, msg.superChat.id, scVersion))) continue;
        if (activeMatchers.length > 0 && activeMatchers.some((fn) => fn(msg.text))) {
          continue;
        }
        filtered.push(msg);
      }

      if (seenIdsRef.current.size > 500) {
        seenIdsRef.current = new Set(Array.from(seenIdsRef.current).slice(-250));
      }
      if (filtered.length === 0) return;

      if (cfg.mode === 'chat') {
        setChatMessages((prev) => {
          const next = [...prev, ...filtered];
          return next.length > MAX_CHAT_MESSAGES ? next.slice(next.length - MAX_CHAT_MESSAGES) : next;
        });
        return;
      }

      // Skip building scroll sprites & running Canvas while pane or window is invisible
      if (document.hidden || cfg.isObscured) return;

      const canvas = canvasRef.current;
      if (!canvas) return;
      const { w, h, dpr } = sizeRef.current;
      if (w <= 10 || h <= 10) return;

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const effFont = computeEffectiveFontSize(w, cfg.baseFont, cfg.explicitFontScale);
      const maxLanes = computeDanmakuMaxLanes(h, effFont);
      ctx.font = canvasFont(effFont);

      const existing = bulletsRef.current;
      // Prioritize SC projections ahead of normal flood messages for both cap and lane allocation
      const ordered = filtered.some((m) => Boolean(m.superChat))
        ? [...filtered.filter((m) => Boolean(m.superChat)), ...filtered.filter((m) => !m.superChat)]
        : filtered;
      let added = 0;

      for (const msg of ordered) {
        if (added >= 10) break;
        const displayText = msg.superChat
          ? buildSuperChatProjectionText({ priceLabel: msg.superChat.priceLabel, text: msg.text })
          : msg.text;
        const color = msg.superChat ? '#fde68a' : msg.color || '#ffffff';
        const cacheKey = `${effFont}|${dpr}|${color}|${displayText}`;
        const cachedEntry = spriteCacheRef.current.get(cacheKey);
        const textWidth = cachedEntry
          ? cachedEntry.textWidth
          : Math.ceil(ctx.measureText(displayText).width);
        const baseSpeed = computeDanmakuBaseSpeed(w, textWidth, effFont);
        const spawnX = w + 12 + added * 16;

        let chosenLane = -1;
        for (let lane = 0; lane < maxLanes; lane++) {
          let rightmost: CanvasBullet | null = null;
          let rightmostTail = -Infinity;
          for (let i = 0; i < existing.length; i++) {
            const b = existing[i];
            if (b.lane === lane) {
              const tail = b.x + b.width;
              if (tail > rightmostTail) {
                rightmostTail = tail;
                rightmost = b;
              }
            }
          }
          if (rightmostTail >= w - 28) continue;
          if (rightmost && baseSpeed > rightmost.speedPxPerSec) {
            const prevExitSec = Math.max(0, rightmostTail / rightmost.speedPxPerSec);
            const newHeadAtExit = spawnX - baseSpeed * prevExitSec;
            if (newHeadAtExit < 24) continue;
          }
          chosenLane = lane;
          break;
        }
        if (chosenLane === -1) continue;

        const sprite = acquireSprite(ctx, displayText, color, effFont, dpr, textWidth);

        existing.push({
          id: msg.id,
          ...(msg.superChat ? { scId: msg.superChat.id, repeatText: msg.text } : {}),
          text: displayText,
          color,
          isSelf: msg.isSelf,
          lane: chosenLane,
          x: spawnX,
          width: textWidth,
          speedPxPerSec: baseSpeed,
          sprite,
        });
        added += 1;
      }

      if (existing.length > MAX_CANVAS_BULLETS) {
        const dropped = existing.splice(0, existing.length - MAX_CANVAS_BULLETS);
        for (let i = 0; i < dropped.length; i++) {
          const oldSp = dropped[i].sprite;
          dropped[i].sprite = null;
          releaseSpriteRef(oldSp);
        }
      }

      if (added > 0) {
        bulletLayoutSizeRef.current = { w, h };
        ensureLoop.current();
      }
    };
    const unsub = subscribeFn(slotIndex, (batch) => {
      const currentBatch = deliveryRoomKey
        ? batch.filter((msg) => !msg.deliveryRoomKey || msg.deliveryRoomKey === deliveryRoomKey)
        : batch;
      if (currentBatch.length === 0) return;
      const scVersion = scProjectionRef.current.resyncVersion;
      if (delayQueue) {
        delayQueue.enqueue(() => displayBatch(currentBatch, scVersion), true);
      } else {
        displayBatch(currentBatch, scVersion);
      }
    });

    return () => {
      active = false;
      unsub();
    };
  }, [enabled, slotIndex, subscribeBatch, streamKey, delayQueue, deliveryRoomKey]);

  // Remove revoked SCs from both chatMessages and active scrolling Canvas bullets
  useEffect(() => {
    if (!enabled || !canSubscribeSuperChat) return;
    let active = true;
    const removeSuperChats = (event: SuperChatEvent) => {
      if (!active) return;
      const previous = scProjectionRef.current;
      const nextState = updateSuperChatProjectionState(previous, event);
      scProjectionRef.current = nextState;
      const deletedIds = new Set(event.deletedIds);
      const keep = (id?: string) => !id || (!deletedIds.has(id) &&
        canDisplaySuperChatProjection(nextState, id, previous.resyncVersion));
      setChatMessages((prev) => {
        const next = prev.filter(m => keep(m.superChat?.id));
        return next.length === prev.length ? prev : next;
      });
      setSelection(current => keep(current?.scId) ? current : null);
      const bullets = bulletsRef.current;
      if (bullets.length > 0) {
        let removedAny = false;
        const kept: CanvasBullet[] = [];
        for (let i = 0; i < bullets.length; i++) {
          const b = bullets[i];
          if (!keep(b.scId)) {
            const sp = b.sprite;
            b.sprite = null;
            releaseSpriteRef(sp);
            removedAny = true;
          } else {
            kept.push(b);
          }
        }
        if (removedAny) {
          bulletsRef.current = kept;
          drawnHitsRef.current.length = 0;
          needsRedrawRef.current = true;
          ensureLoop.current();
        }
      }
    };
    if (lastSuperChatResync.current !== superChatResyncToken && platform) {
      lastSuperChatResync.current = superChatResyncToken;
      removeSuperChats({ slotIndex, platform, roomKey: scBindingKey, leaseGeneration: 0, revision: 0, resyncRequired: true });
    }
    const unsubscribe = (subscribeSuperChat ?? subscribeSlotSuperChat)(slotIndex, (ev) => {
      const resyncProjection = Boolean(subscribeSuperChat && ev.resyncRequired);
      if ((!ev.deletedIds?.length && !resyncProjection) ||
          (deliveryRoomKey && ev.deliveryRoomKey && ev.deliveryRoomKey !== deliveryRoomKey)) return;
      const projectionEvent = { ...ev, resyncRequired: resyncProjection };
      if (delayQueue && !resyncProjection) {
        delayQueue.enqueue(() => removeSuperChats(projectionEvent));
      } else {
        removeSuperChats(projectionEvent);
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [enabled, slotIndex, canSubscribeSuperChat, subscribeSuperChat, streamKey, delayQueue, deliveryRoomKey, superChatResyncToken, platform, scBindingKey]);

  // Auto-scroll mini chat stream unless hovered
  useEffect(() => {
    if (mode !== 'chat' || chatHovered) return;
    const el = chatScrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [chatMessages, mode, chatHovered]);

  const selectDanmaku = useCallback((text: string, scId: string | undefined, clientX: number, clientY: number, row?: HTMLElement, keyboard = false) => {
    const player = playerRef.current;
    if (!player || !canRepeat) return;
    const rect = player.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const scaleX = player.clientWidth / rect.width;
    const chatRight = row?.closest('.danmaku-chat-panel')?.getBoundingClientRect().right;
    setRepeatFailure(null);
    setSelection({
      text,
      scId,
      x: (clientX - rect.left) * scaleX,
      y: (clientY - rect.top) * player.clientHeight / rect.height,
      chatRight: chatRight === undefined ? undefined : (chatRight - rect.left) * scaleX,
      keyboard,
    });
  }, [playerRef, canRepeat]);

  useLayoutEffect(() => {
    if (!canRepeat) drawnHitsRef.current.length = 0;
    setSelection(null);
    setRepeatFailure(null);
  }, [streamKey, mode, enabled, isObscured, canRepeat]);

  useEffect(() => {
    const player = playerRef.current;
    if (!player || !enabled || isObscured || !canRepeat || mode !== 'scroll') return;
    const selectFromFrame = (event: MouseEvent) => {
      if (!styleRef.current.canRepeat || !(event.target instanceof HTMLVideoElement) || event.button !== 0) return;
      const canvas = canvasRef.current;
      const rect = canvas?.getBoundingClientRect();
      if (!rect?.width || !rect.height || event.detail > 1) {
        setSelection(null);
        return;
      }
      const { w, h } = sizeRef.current;
      const x = (event.clientX - rect.left) * w / rect.width;
      const y = (event.clientY - rect.top) * h / rect.height;
      if (x >= 0 && x < w && y >= 0 && y < h) {
        const hits = drawnHitsRef.current;
        for (let i = hits.length - 1; i >= 0; i -= 1) {
          const hit = hits[i];
          if (x >= hit.left && x < hit.right && y >= hit.top && y < hit.bottom) {
            selectDanmaku(hit.text, hit.scId, event.clientX, event.clientY);
            return;
          }
        }
      }
      setSelection(null);
    };
    player.addEventListener('click', selectFromFrame);
    return () => player.removeEventListener('click', selectFromFrame);
  }, [playerRef, enabled, isObscured, canRepeat, mode, selectDanmaku]);

  useLayoutEffect(() => {
    const player = playerRef.current;
    const popup = repeatPopoverRef.current;
    if (!selection || !player || !popup) return;
    const place = () => {
      const gap = 8;
      const y = Math.max(0, Math.min(player.clientHeight, selection.y));
      const side = (selection.chatRight ?? player.clientWidth) + gap;
      if (side + popup.offsetWidth + gap <= player.clientWidth) {
        popup.style.maxHeight = `${Math.max(0, player.clientHeight - gap * 2)}px`;
        popup.style.left = `${side}px`;
        const top = Math.min(y - popup.offsetHeight / 2, player.clientHeight - popup.offsetHeight - gap);
        popup.style.top = `${Math.max(gap, top)}px`;
        return;
      }
      const above = Math.max(0, y - gap * 2);
      const below = Math.max(0, player.clientHeight - y - gap * 2);
      const popupHeight = popup.scrollHeight + popup.offsetHeight - popup.clientHeight;
      const placeBelow = popupHeight <= below || below >= above;
      popup.style.maxHeight = `${placeBelow ? below : above}px`;
      const left = Math.min(selection.x, player.clientWidth - popup.offsetWidth - gap);
      popup.style.left = `${Math.max(gap, left)}px`;
      popup.style.top = `${placeBelow ? y + gap : y - popup.offsetHeight - gap}px`;
    };
    place();
    if (selection.keyboard) popup.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const observer = new ResizeObserver(place);
    observer.observe(player);
    observer.observe(popup);
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !popup.contains(event.target)) setSelection(null);
    };
    const handlePopupKeys = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === 'Enter' && event.target === player) setSelection(null);
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (popup.contains(document.activeElement)) player.focus({ preventScroll: true });
      setSelection(null);
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('keydown', handlePopupKeys, true);
    return () => {
      observer.disconnect();
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('keydown', handlePopupKeys, true);
    };
  }, [playerRef, selection]);

  const handleSubmitChatInput = async (e: React.FormEvent) => {
    e.preventDefault();
    if (touchLocked || !onSendDanmaku || sendState !== 'idle' || !chatInput.trim()) return;
    const res = await onSendDanmaku(chatInput);
    if (res.ok) setChatInput('');
    window.setTimeout(() => chatInputRef.current?.focus(), 0);
  };

  const handleRepeat = async () => {
    if (!canRepeat || !selection || !onSendDanmaku || !isPlatformLoggedIn || sendState !== 'idle' || selection.text.length > maxLength) return;
    setRepeatFailure(null);
    const res = await onSendDanmaku(selection.text);
    if (res.ok) {
      setSelection((current) => current === selection ? null : current);
    } else if (res.error) {
      setRepeatFailure({ selection, message: res.error });
    }
  };

  if (!enabled) return null;

  const canReceiveDirect = !platform || supportsDirectDanmaku(platform);
  if (!canReceiveDirect && mode === 'scroll') {
    return null;
  }

  const repeatTooLong = Boolean(selection && selection.text.length > maxLength);
  const repeatStatus = repeatTooLong
    ? `这条弹幕超过 ${maxLength} 字`
    : repeatFailure?.selection === selection
      ? repeatFailure?.message
      : sendState === 'cooldown' ? '请稍候再发' : undefined;
  const repeatPopover = selection && platform && canRepeat && !isObscured && (
    <div
      ref={repeatPopoverRef}
      className="danmaku-repeat-popover"
      role="group"
      aria-label="弹幕 +1"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      <div className="danmaku-repeat-row">
        <span className="danmaku-repeat-preview" title={selection.text}>{selection.text}</span>
        {isPlatformLoggedIn ? (
          <button
            type="button"
            className="danmaku-repeat-action"
            aria-label="发送这条弹幕"
            disabled={repeatTooLong || sendState !== 'idle'}
            onClick={() => void handleRepeat()}
          >
            {sendState === 'sending' ? '发送中' : '+1'}
          </button>
        ) : loginHint ? (
          <span className="danmaku-repeat-status">{loginHint}</span>
        ) : (
          <button type="button" className="danmaku-repeat-action" onClick={() => onLoginPlatform?.(platform)}>
            登录{PLATFORMS[platform].shortName}
          </button>
        )}
      </div>
      {repeatStatus && <div className="danmaku-repeat-status" role="status">{repeatStatus}</div>}
    </div>
  );

  if (mode === 'chat') {
    const filteredChatMessages = chatMessages.filter((m) => {
      if (m.superChat && !showSuperChat) return false;
      if (matchers.length > 0 && matchers.some((fn) => fn(m.text))) return false;
      return true;
    });
    const visibleChatMessages = miniMode ? filteredChatMessages.slice(-4) : filteredChatMessages;
    const ChatRow = canRepeat ? 'button' : 'div';
    const chatPanel = (
      <div
        className={`danmaku-chat-panel ${miniMode ? 'is-mini' : ''}`}
        style={{ opacity: Math.min(1, safeOpacity + 0.08) }}
        onMouseEnter={() => setChatHovered(true)}
        onMouseLeave={() => setChatHovered(false)}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <div className="danmaku-chat-scroll" ref={chatScrollRef}>
          {visibleChatMessages.length === 0 ? (
            <div className="danmaku-chat-empty">
              {canReceiveDirect
                ? '等待弹幕流入...'
                : '小红书暂不支持直连弹幕，切网页模式可看/发评论'}
            </div>
          ) : (
            visibleChatMessages.map((m) => {
              const sc = m.superChat;
              const palette = sc ? resolveSuperChatPalette(sc.price, sc.bgColor, sc.headerColor) : undefined;
              const rowStyle = {
                fontSize: Math.max(11, Math.min(15, safeFontSize - 5)),
                ...(palette ? { '--sc-header': palette.headerColor, '--sc-bg': palette.bgColor } : {}),
              };
              return (
                <ChatRow
                  key={m.id}
                  type={canRepeat ? 'button' : undefined}
                  className={`danmaku-chat-row${m.isSelf ? ' is-self' : ''}${sc ? ' is-superchat' : ''}`}
                  style={rowStyle}
                  onClick={canRepeat ? (event) => {
                    const row = event.currentTarget;
                    if (event.detail === 0) {
                      const rect = row.getBoundingClientRect();
                      selectDanmaku(m.text, sc?.id, rect.left + rect.width / 2, rect.top + rect.height / 2, row, true);
                    } else {
                      selectDanmaku(m.text, sc?.id, event.clientX, event.clientY, row);
                    }
                  } : undefined}
                >
                  {sc && <span className="danmaku-chat-sc-badge">{sc.priceLabel}</span>}
                  {m.user && <span className="danmaku-chat-user">{m.user}：</span>}
                  <span className="danmaku-chat-text" style={!sc && m.color ? { color: m.color } : undefined}>
                    {m.text}
                  </span>
                </ChatRow>
              );
            })
          )}
        </div>

        {!touchLocked && !miniMode && platform && onSendDanmaku && (
          <div className="danmaku-chat-composer">
            {canDirectSend ? (
              isPlatformLoggedIn ? (
                <form
                  className="danmaku-chat-composer-form"
                  onSubmit={(e) => void handleSubmitChatInput(e)}
                >
                  <input
                    ref={chatInputRef}
                    className="danmaku-chat-input"
                    value={chatInput}
                    maxLength={maxLength}
                    onChange={(e) => setChatInput(e.target.value)}
                    placeholder={sendState === 'cooldown' ? '稍候再发弹幕' : '发条弹幕 (Enter)...'}
                    disabled={sendState === 'sending'}
                  />
                  <button
                    type="submit"
                    className="danmaku-chat-send-btn"
                    disabled={sendState !== 'idle' || !chatInput.trim()}
                    title={`发送${PLATFORMS[platform].shortName}弹幕`}
                  >
                    <Send size={12} />
                  </button>
                </form>
              ) : loginHint ? (
                <span className="danmaku-chat-helper-row">{loginHint}</span>
              ) : (
                <button
                  type="button"
                  className="danmaku-chat-helper-btn"
                  onClick={() => onLoginPlatform?.(platform)}
                >
                  <KeyRound size={11} />
                  <span>登录{PLATFORMS[platform].shortName}后可发弹幕</span>
                </button>
              )
            ) : (
              <div className="danmaku-chat-helper-row">
                <span>当前平台支持网页发弹幕</span>
                {onSwitchToWebMode && (
                  <button
                    type="button"
                    className="danmaku-chat-switch-btn"
                    onClick={onSwitchToWebMode}
                  >
                    <Globe size={10} />
                    <span>切网页发</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    );
    return (
      <>
        {chatPanel}
        {repeatPopover}
      </>
    );
  }

  return (
    <>
      <canvas
        ref={canvasRef}
        className="danmaku-canvas-layer"
        style={{ height: `${Math.round(areaRatio * 100)}%` }}
        aria-hidden="true"
      />
      {repeatPopover}
    </>
  );
});
