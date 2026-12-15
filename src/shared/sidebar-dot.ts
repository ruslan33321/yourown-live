/**
 * 侧栏开关浮钮的几何。
 *
 * 位置存成 0..1 的分数，参照系是**窗口**而不是视频区：点一下收起侧栏、视频区
 * 宽度变了，钮还得停在屏幕上的原处。用"分数 × 视频区宽度"就会跟着横移一两百
 * 像素 —— 用户会觉得"我明明放这儿，它自己跑了"，双击复位也会因为钮挪了位置而
 * 打空。视频区只在钮要越界时才把它推回来（bounds）。
 *
 * 默认停在左下角、抬离底部 72px：网页版播放器（抖音、B 站）的进度条和底部
 * 导航贴着画面下沿，浮钮压上去就拖不动了 —— 这正是上一版 132×96 隐形热区的
 * 毛病。但**拖拽范围**是整个视频区，用户想把钮放到最边上也放得下，默认值只是
 * 默认值。
 */

export const SIDEBAR_DOT_SIZE = 32;
/** 默认距视频区左沿的距离。 */
const DEFAULT_LEFT_INSET = 10;
/** 默认距窗口底部的距离（让出播放器控件条）。 */
const DEFAULT_BOTTOM_CLEARANCE = 72;
/** 极端窄的分屏也不能把钮压成一条线。 */
const MIN_DOT_SIZE = 18;
/** 圆点与视频区边缘之间留出的空隙（单侧）；小分屏里靠它把钮缩到 MIN_DOT_SIZE。 */
const DOT_EDGE_MARGIN = 4;

export interface SidebarDotPosition {
  x: number;
  y: number;
}

/** 圆点必须待着的矩形（视频区），坐标为窗口坐标。 */
export interface SidebarDotBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * 一次布局需要的参照系：窗口尺寸（分数的参照系）+ 视频区矩形。
 *
 * 这两样在每次计算里都一起用，分开传容易把 width/height 和 bounds.width/height
 * 弄混，所以打包成一个对象。
 */
export interface SidebarDotFrame {
  /** 窗口尺寸。 */
  width: number;
  height: number;
  /** 视频区在窗口里的矩形；不传视为整个窗口（视频区占满的情形）。 */
  bounds?: SidebarDotBounds;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * 统一的"这一帧里能做什么"：圆点直径与两条轴上的行程。
 *
 * layout、默认位置、拖拽三处都必须用同一份行程，否则拖动量和回算会错开，
 * 表现为"拖一段、松手跳一下"。
 */
function resolveTravel(frame: SidebarDotFrame) {
  const viewW = Math.max(0, frame.width);
  const viewH = Math.max(0, frame.height);
  const box: SidebarDotBounds = frame.bounds ?? {
    left: 0,
    top: 0,
    width: viewW,
    height: viewH,
  };
  const boxW = Math.max(0, box.width);
  const boxH = Math.max(0, box.height);
  const size = Math.max(
    MIN_DOT_SIZE,
    Math.min(SIDEBAR_DOT_SIZE, Math.min(boxW, boxH) - 2 * DOT_EDGE_MARGIN)
  );
  return {
    box,
    boxW,
    boxH,
    size,
    travelX: Math.max(0, viewW - size),
    travelY: Math.max(0, viewH - size),
  };
}

function toFraction(windowPx: number, travel: number): number {
  return travel > 0 ? clamp01(windowPx / travel) : 0;
}

/**
 * 解析持久化的位置；没存过、坏 JSON、越界、NaN 都返回 null，由调用方决定默认值
 * （默认值需要知道窗口尺寸，所以不在这里算）。
 */
export function parseSidebarDotPosition(raw: string | null): SidebarDotPosition | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const { x, y } = parsed as { x?: unknown; y?: unknown };
      if (
        typeof x === 'number' && typeof y === 'number' &&
        Number.isFinite(x) && Number.isFinite(y) &&
        x >= 0 && x <= 1 && y >= 0 && y <= 1
      ) {
        return { x, y };
      }
    }
  } catch {
    // 损坏或旧版本的偏好，交给调用方用默认值。
  }
  return null;
}

export interface SidebarDotLayout {
  /** 相对 bounds（视频区）左上角的像素坐标。 */
  left: number;
  top: number;
  size: number;
  /** 横向/纵向可用行程（窗口坐标）；为 0 时该轴不可拖动。 */
  travelX: number;
  travelY: number;
  /** 落在视频区内所允许的分数区间，拖动时用它夹住，避免贴边后攒下"欠账"。 */
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/**
 * 把分数位置换算成像素矩形。
 *
 * 分数的参照系是窗口，`frame.bounds` 是视频区在窗口里的矩形；返回的 left/top
 * 是相对视频区的坐标，保证整个圆点落在视频区内。
 */
export function layoutSidebarDot(
  position: SidebarDotPosition,
  frame: SidebarDotFrame
): SidebarDotLayout {
  const { box, boxW, boxH, size, travelX, travelY } = resolveTravel(frame);

  // 窗口坐标 → 视频区局部坐标，再夹进视频区。
  const windowLeft = clamp01(position.x) * travelX;
  const windowTop = clamp01(position.y) * travelY;
  const maxLeft = Math.max(0, boxW - size);
  const maxTop = Math.max(0, boxH - size);
  const left = Math.min(maxLeft, Math.max(0, windowLeft - box.left));
  const top = Math.min(maxTop, Math.max(0, windowTop - box.top));

  const minX = toFraction(box.left, travelX);
  const maxX = Math.max(minX, toFraction(box.left + maxLeft, travelX));
  const minY = toFraction(box.top, travelY);
  const maxY = Math.max(minY, toFraction(box.top + maxTop, travelY));

  return { left, top, size, travelX, travelY, minX, maxX, minY, maxY };
}

/**
 * 默认位置：视频区左下角、抬离底部 72px。
 * 存成分数之前需要窗口尺寸，所以只能在拿到几何后算 —— 这就是它单独一个函数的原因。
 */
export function defaultSidebarDotPosition(frame: SidebarDotFrame): SidebarDotPosition {
  const { box, size, travelX, travelY } = resolveTravel(frame);
  const windowLeft = box.left + DEFAULT_LEFT_INSET;
  const windowTop = box.top + box.height - size - DEFAULT_BOTTOM_CLEARANCE;
  return {
    x: toFraction(windowLeft, travelX),
    y: toFraction(windowTop, travelY),
  };
}

/** 把一次拖拽的像素位移换算回分数位置，并夹在视频区允许的区间内。 */
export function moveSidebarDot(
  start: SidebarDotPosition,
  travel: Pick<SidebarDotLayout, 'travelX' | 'travelY'> &
    Partial<Pick<SidebarDotLayout, 'minX' | 'maxX' | 'minY' | 'maxY'>>,
  dx: number,
  dy: number
): SidebarDotPosition {
  const clampTo = (value: number, min: number | undefined, max: number | undefined) => {
    const low = min ?? 0;
    const high = Math.max(low, max ?? 1);
    return Math.min(high, Math.max(low, value));
  };
  return {
    x: travel.travelX > 0
      ? clampTo(start.x + dx / travel.travelX, travel.minX, travel.maxX)
      : 0,
    y: travel.travelY > 0
      ? clampTo(start.y + dy / travel.travelY, travel.minY, travel.maxY)
      : 0,
  };
}

/** 序列化时保留 4 位小数，避免 localStorage 里出现一长串浮点噪声。 */
export function serializeSidebarDotPosition(position: SidebarDotPosition): string {
  return JSON.stringify({
    x: Math.round(clamp01(position.x) * 10000) / 10000,
    y: Math.round(clamp01(position.y) * 10000) / 10000,
  });
}