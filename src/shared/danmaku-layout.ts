export const DANMAKU_SPEED_MIN = 0.4;
export const DANMAKU_SPEED_MAX = 1.6;
export const DANMAKU_SPEED_DEFAULT = 1;

export const DANMAKU_FONT_SIZE_MIN = 12;
export const DANMAKU_FONT_SIZE_MAX = 28;
export const DANMAKU_FONT_SIZE_DEFAULT = 18;

export interface ResizeableDanmakuBullet {
  lane: number;
  x: number;
  width: number;
  speedPxPerSec: number;
}

export function clampDanmakuSpeed(
  speed: unknown,
  fallback = DANMAKU_SPEED_DEFAULT
): number {
  if (typeof speed !== 'number' || !Number.isFinite(speed)) {
    return fallback;
  }
  const clamped = Math.max(DANMAKU_SPEED_MIN, Math.min(DANMAKU_SPEED_MAX, speed));
  return Math.round(clamped * 100) / 100;
}

export function clampDanmakuFontSize(
  fontSize: unknown,
  fallback = DANMAKU_FONT_SIZE_DEFAULT
): number {
  if (typeof fontSize !== 'number' || !Number.isFinite(fontSize)) {
    return fallback;
  }
  return Math.max(DANMAKU_FONT_SIZE_MIN, Math.min(DANMAKU_FONT_SIZE_MAX, Math.round(fontSize)));
}

/**
 * Computes effective rendered danmaku font size (CSS px) for the current canvas width.
 * - When `explicitFontScale` is omitted (desktop panes), preserves `baseFont` in normal
 *   windowed panes (560..1080px), shrinks gently in narrow split cells (<560px), and scales
 *   up smoothly on wide / fullscreen viewports (>1080px, capped at 1.55x).
 * - When `explicitFontScale` is provided (TV receiver presets), honors the explicit scale.
 */
export function computeEffectiveDanmakuFontSize(
  canvasWidth: number,
  fontSize: number,
  explicitFontScale?: number
): number {
  const baseFont = clampDanmakuFontSize(fontSize);

  if (typeof explicitFontScale === 'number' && Number.isFinite(explicitFontScale)) {
    const safeScale = Math.max(0.75, Math.min(2.6, explicitFontScale));
    const scaled = Math.max(12, Math.min(64, Math.round(baseFont * safeScale)));
    if (!Number.isFinite(canvasWidth) || canvasWidth <= 0) return scaled;
    const narrowScale = canvasWidth < 560 ? Math.max(0.72, canvasWidth / 560) : 1;
    return Math.max(11, Math.min(64, Math.round(scaled * narrowScale)));
  }

  if (!Number.isFinite(canvasWidth) || canvasWidth <= 0) {
    return baseFont;
  }

  let viewportScale = 1;
  if (canvasWidth < 560) {
    viewportScale = Math.max(0.72, canvasWidth / 560);
  } else if (canvasWidth > 1080) {
    viewportScale = Math.min(1.55, Math.pow(canvasWidth / 1080, 0.42));
  }

  return Math.max(11, Math.min(64, Math.round(baseFont * viewportScale)));
}

export function computeDanmakuLineHeight(effectiveFontSize: number): number {
  const font =
    Number.isFinite(effectiveFontSize) && effectiveFontSize > 0
      ? effectiveFontSize
      : DANMAKU_FONT_SIZE_DEFAULT;
  return Math.round(font * 1.42);
}

export function computeDanmakuMaxLanes(canvasHeight: number, effectiveFontSize: number): number {
  if (!Number.isFinite(canvasHeight) || canvasHeight <= 0) return 2;
  const lineHeight = computeDanmakuLineHeight(effectiveFontSize);
  return Math.max(2, Math.floor((canvasHeight - 14) / lineHeight));
}

/**
 * Computes baseline horizontal scroll velocity (CSS px/sec at 1.0x user speed).
 * Uses sublinear power scaling (w^0.42) anchored at 640px windowed width with a strict
 * upper cap on viewport velocity, keeping character reading rate (~6-7.3 em/s) consistent
 * across split panes, 1080p, 2K, ultrawide, and 4K fullscreen displays.
 */
export function computeDanmakuBaseSpeed(
  canvasWidth: number,
  textWidth: number,
  effectiveFontSize: number
): number {
  const w = Number.isFinite(canvasWidth) && canvasWidth > 0 ? canvasWidth : 640;
  const tw = Number.isFinite(textWidth) && textWidth > 0 ? textWidth : 0;
  const font =
    Number.isFinite(effectiveFontSize) && effectiveFontSize > 0
      ? effectiveFontSize
      : DANMAKU_FONT_SIZE_DEFAULT;

  const rawViewportSpeed = 92 * Math.pow(w / 640, 0.42);
  const viewportSpeed = Math.max(84, Math.min(180, rawViewportSpeed));

  const effectiveChars = tw / Math.max(11, font);
  const fontRatio = Math.max(0.85, Math.min(1.3, font / 18));
  const lengthBonus = Math.min(28, effectiveChars * 1.6) * fontRatio;

  return Math.round((viewportSpeed + lengthBonus) * 10) / 10;
}

export function remapBulletXOnResize(
  prevX: number,
  prevCanvasWidth: number,
  nextCanvasWidth: number,
  fontScaleRatio = 1
): number {
  if (
    !Number.isFinite(prevCanvasWidth) ||
    !Number.isFinite(nextCanvasWidth) ||
    prevCanvasWidth <= 0 ||
    nextCanvasWidth <= 0 ||
    prevCanvasWidth === nextCanvasWidth
  ) {
    return prevX;
  }
  if (prevX > prevCanvasWidth) {
    return nextCanvasWidth + Math.min(160, prevX - prevCanvasWidth);
  }
  if (prevX >= 0) {
    return (prevX / prevCanvasWidth) * nextCanvasWidth;
  }
  const safeRatio = Number.isFinite(fontScaleRatio) && fontScaleRatio > 0 ? fontScaleRatio : 1;
  return prevX * safeRatio;
}

/**
 * Enforces valid lane bounds, minimum 20px same-lane horizontal gap, and anti-overtake
 * velocity clamping using each bullet's final measured `width`, while strictly preserving
 * the input array's chronological FIFO order among surviving bullets.
 */
export function stabilizeDanmakuLanes<T extends ResizeableDanmakuBullet>(
  bullets: T[],
  canvasWidth: number,
  canvasHeight: number,
  effectiveFontSize: number
): { kept: T[]; dropped: T[] } {
  if (bullets.length === 0) {
    return { kept: [], dropped: [] };
  }

  const maxLanes = computeDanmakuMaxLanes(canvasHeight, effectiveFontSize);
  const byLane = new Map<number, T[]>();
  const dropped: T[] = [];

  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i];
    if (b.lane < 0 || b.lane >= maxLanes || b.x + b.width < -12) {
      dropped.push(b);
      continue;
    }
    let laneList = byLane.get(b.lane);
    if (!laneList) {
      laneList = [];
      byLane.set(b.lane, laneList);
    }
    laneList.push(b);
  }

  const minGap = 20;
  const maxQueuedX = canvasWidth + 140;
  const keptSet = new Set<T>();

  for (const laneList of byLane.values()) {
    laneList.sort((a, b) => a.x - b.x);
    let prevTail = -Infinity;
    let prevSpeed = Infinity;

    for (let i = 0; i < laneList.length; i++) {
      const b = laneList[i];
      if (prevTail > -Infinity) {
        const minAllowedX = prevTail + minGap;
        if (b.x < minAllowedX) {
          if (minAllowedX > maxQueuedX) {
            dropped.push(b);
            continue;
          }
          b.x = minAllowedX;
        }
        if (b.speedPxPerSec > prevSpeed && prevTail > 0 && prevSpeed > 0) {
          const prevExitSec = prevTail / prevSpeed;
          const headAtExit = b.x - b.speedPxPerSec * prevExitSec;
          if (headAtExit < minGap) {
            b.speedPxPerSec = prevSpeed;
          }
        }
      }
      prevTail = b.x + b.width;
      prevSpeed = b.speedPxPerSec;
      keptSet.add(b);
    }
  }

  // Preserve original chronological FIFO order among surviving bullets
  const kept: T[] = [];
  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i];
    if (keptSet.has(b)) {
      kept.push(b);
    }
  }

  return { kept, dropped };
}

/**
 * Proportionally repositions, re-paces, and de-overlaps in-flight bullets when entering
 * or exiting fullscreen (or resizing split panes), preventing lane-blocking offscreen tails
 * and preventing same-lane collisions when viewport width shrinks faster than glyph width.
 */
export function reflowBulletsOnResize<T extends ResizeableDanmakuBullet>(
  bullets: T[],
  prevWidth: number,
  nextWidth: number,
  nextHeight: number,
  prevEffFont: number,
  nextEffFont: number,
  measureNextWidth?: (bullet: T, nextEffFont: number) => number
): { kept: T[]; dropped: T[] } {
  if (bullets.length === 0) {
    return { kept: [], dropped: [] };
  }

  const maxLanes = computeDanmakuMaxLanes(nextHeight, nextEffFont);
  const fontRatio =
    prevEffFont > 0 && nextEffFont > 0 ? nextEffFont / prevEffFont : 1;
  const widthChanged = prevWidth > 0 && nextWidth > 0 && prevWidth !== nextWidth;
  const fontChanged = prevEffFont > 0 && nextEffFont > 0 && prevEffFont !== nextEffFont;

  if (!widthChanged && !fontChanged) {
    const kept: T[] = [];
    const dropped: T[] = [];
    for (let i = 0; i < bullets.length; i++) {
      const b = bullets[i];
      if (b.lane < 0 || b.lane >= maxLanes || b.x + b.width < -12) {
        dropped.push(b);
      } else {
        kept.push(b);
      }
    }
    return { kept, dropped };
  }

  const candidates: T[] = [];
  const dropped: T[] = [];

  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i];
    if (b.lane < 0 || b.lane >= maxLanes) {
      dropped.push(b);
      continue;
    }
    if (widthChanged) {
      b.x = remapBulletXOnResize(b.x, prevWidth, nextWidth, fontRatio);
    }
    const measuredW = measureNextWidth ? measureNextWidth(b, nextEffFont) : b.width * fontRatio;
    b.width = Math.max(4, Math.round(measuredW));
    b.speedPxPerSec = computeDanmakuBaseSpeed(nextWidth, b.width, nextEffFont);
    if (b.x + b.width < -12) {
      dropped.push(b);
      continue;
    }
    candidates.push(b);
  }

  const stabilized = stabilizeDanmakuLanes(candidates, nextWidth, nextHeight, nextEffFont);
  for (let i = 0; i < stabilized.dropped.length; i++) {
    dropped.push(stabilized.dropped[i]);
  }
  return { kept: stabilized.kept, dropped };
}
