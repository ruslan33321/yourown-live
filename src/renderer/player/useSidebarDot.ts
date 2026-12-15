import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import {
  defaultSidebarDotPosition,
  layoutSidebarDot,
  moveSidebarDot,
  parseSidebarDotPosition,
  serializeSidebarDotPosition,
  type SidebarDotFrame,
  type SidebarDotPosition,
} from '../../shared/sidebar-dot';

const STORAGE_KEY = 'yourownlive:sidebar-dot';
/** 小于这个位移算"点击"，超过才算"拖拽"。 */
const DRAG_THRESHOLD_PX = 4;

function loadPosition(): SidebarDotPosition | null {
  try {
    return parseSidebarDotPosition(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

/**
 * 侧栏开关浮钮的拖拽与记忆。
 *
 * 只有圆点本身接收指针事件，没有任何"热区"包在外层 —— 上一版用一个 132×96 的
 * 透明容器当指针靶子，结果网页播放器左下角的进度条、音量条全被挡住。
 *
 * 拖拽期间会铺一层全尺寸透明遮罩（见 SidebarToggleDot 的 `.sidebar-drag-shield`），
 * 原因：视频区是 <webview>，指针一旦移到它上方，事件就被访客进程吃掉了 ——
 * 宿主页面（包括 pointer capture）收不到任何 pointermove，浮钮会卡在原地。
 * 遮罩是宿主页面自己的元素，盖在 webview 之上就能正常收事件；拖完即撤，
 * 平时不存在，所以不会重新变成挡点击的热区。
 */
export function useSidebarDot(gridRef: RefObject<HTMLElement | null>, enabled: boolean) {
  const [position, setPosition] = useState<SidebarDotPosition | null>(loadPosition);
  const [geometry, setGeometry] = useState<{
    viewport: { width: number; height: number };
    grid: { left: number; top: number; width: number; height: number };
  }>({
    viewport: { width: 0, height: 0 },
    grid: { left: 0, top: 0, width: 0, height: 0 },
  });
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{
    id: number;
    x: number;
    y: number;
    start: SidebarDotPosition;
  } | null>(null);
  const moved = useRef(false);

  /**
   * 量窗口与视频区尺寸。
   *
   * 注意：圆点自己是容器的子节点，而 React 挂 ref 的顺序是"子组件的 layout
   * effect 先跑、父节点的 ref 后挂"，所以这里第一次读 `gridRef.current` 很可能
   * 还是 null。不能读不到就 return（依赖不变就再也不会重跑，圆点会永远停在
   * 0×0），要等到挂上为止。
   */
  useLayoutEffect(() => {
    if (!enabled) return;
    let rafId = 0;
    let observer: ResizeObserver | null = null;
    let onResize: (() => void) | null = null;

    const attach = () => {
      const grid = gridRef.current;
      if (!grid) {
        rafId = requestAnimationFrame(attach);
        return;
      }
      const measure = () => {
        const rect = grid.getBoundingClientRect();
        setGeometry({
          viewport: { width: window.innerWidth, height: window.innerHeight },
          grid: {
            left: rect.left,
            top: rect.top,
            width: grid.clientWidth,
            height: grid.clientHeight,
          },
        });
      };
      measure();
      observer = new ResizeObserver(measure);
      observer.observe(grid);
      // 窗口缩放会改 viewport，也会连带改视频区，两个都听。
      onResize = measure;
      window.addEventListener('resize', measure);
    };
    attach();

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer?.disconnect();
      if (onResize) window.removeEventListener('resize', onResize);
      drag.current = null;
      // 量不到容器时会整块不渲染（迷你窗/全屏/老板模式），此时不能留着 dragging，
      // 否则重新出现时遮罩已经"按着"，把视频区挡住。
      setDragging(false);
    };
  }, [gridRef, enabled]);

  // 没存过位置时用"左下角、抬离底部 72px"的默认值，但它依赖窗口尺寸，所以等几何到了再算。
  const frame: SidebarDotFrame | null =
    geometry.grid.width > 0 && geometry.grid.height > 0
      ? {
          width: geometry.viewport.width,
          height: geometry.viewport.height,
          bounds: geometry.grid,
        }
      : null;
  const anchor: SidebarDotPosition | null =
    position ?? (frame ? defaultSidebarDotPosition(frame) : null);
  const bounds = anchor && frame ? layoutSidebarDot(anchor, frame) : null;

  // 拖拽事件监听只挂一次，bounds 走 ref，避免每移动一像素就重挂监听。
  const boundsRef = useRef(bounds);
  useLayoutEffect(() => {
    boundsRef.current = bounds;
  }, [bounds]);

  const save = useCallback((next: SidebarDotPosition) => {
    setPosition(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, serializeSidebarDotPosition(next));
    } catch {
      // 存储不可用时，本次会话内仍然生效。
    }
  }, []);

  function begin(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0 || !anchor) return;
    moved.current = false;
    drag.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      start: anchor,
    };
    setDragging(true);
  }

  useEffect(() => {
    if (!dragging) return;

    const apply = (event: PointerEvent, finish: boolean) => {
      const current = drag.current;
      if (!current || event.pointerId !== current.id) return;
      const travel = boundsRef.current;
      if (!travel) {
        drag.current = null;
        return;
      }
      const dx = event.clientX - current.x;
      const dy = event.clientY - current.y;
      if (!moved.current && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) {
        if (finish) drag.current = null;
        return;
      }
      moved.current = true;
      const next = moveSidebarDot(current.start, travel, dx, dy);
      if (finish) {
        drag.current = null;
        save(next);
      } else {
        setPosition(next);
      }
    };

    const onMove = (event: PointerEvent) => apply(event, false);
    const onUp = (event: PointerEvent) => {
      apply(event, true);
      setDragging(false);
    };
    /** 收手：回到拖拽开始时的位置，不写存储。 */
    const abandon = () => {
      const current = drag.current;
      if (!current) return;
      setPosition(current.start);
      drag.current = null;
      setDragging(false);
    };
    const onCancel = (event: PointerEvent) => {
      const current = drag.current;
      if (!current || current.id !== event.pointerId) return;
      abandon();
    };
    // 鼠标在窗口外松开时，pointerup 不会送到这个窗口（Mac 上常见：拖到菜单栏/桌面
    // 再松手）。没有这个兜底，dragging 会一直为真 —— 遮罩常驻，视频区的点击全被
    // 吃掉，正好退回这次要修掉的那个毛病。
    const onBlur = () => abandon();
    // 捕获阶段监听：遮罩、按钮、网页区里的任何元素都逃不掉。
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [dragging, save]);

  /** 复位 = 回到默认位置（左下角），同时清掉记住的值。 */
  const reset = useCallback(() => {
    setPosition(null);
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // 存储不可用时，本次会话内仍然生效。
    }
  }, []);

  return {
    /** 还没量到容器尺寸前不要渲染，免得圆点先在左上角闪一下。 */
    ready: bounds !== null,
    /** 拖拽中：组件据此铺一层全尺寸遮罩，让指针事件留在宿主页面。 */
    dragging,
    left: bounds?.left ?? 0,
    top: bounds?.top ?? 0,
    size: bounds?.size ?? 0,
    /** 上一次指针交互是拖拽时，抑制随后的 click。 */
    suppressClick: () => moved.current,
    reset,
    handlers: {
      onPointerDown: begin,
    },
  };
}