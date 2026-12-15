import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { useRef, type RefObject } from 'react';
import { useSidebarDot } from '../player/useSidebarDot';

/** 两次点击间隔小于这个值算"双击"（复位位置）。 */
const DOUBLE_CLICK_MS = 400;

interface SidebarToggleDotProps {
  /** 视频区域容器：浮钮的坐标与可拖范围都以它为界。 */
  gridRef: RefObject<HTMLElement | null>;
  collapsed: boolean;
  /** 迷你窗、播放器全屏、老板模式下一律不渲染。 */
  hidden: boolean;
  onToggle: () => void;
}

/**
 * 侧栏开关：一个可拖动的 32px 浮钮。
 *
 * 之前是一个 132×96 的透明热区，靠 hover 才亮出按钮，代价是整块区域一直在吃
 * 点击事件 —— 网页版抖音的进度条正好在左下角，拖不动也点不到。现在只有圆点本体
 * 接收事件，位置还能拖到不碍事的地方。
 */
export function SidebarToggleDot({ gridRef, collapsed, hidden, onToggle }: SidebarToggleDotProps) {
  const dot = useSidebarDot(gridRef, !hidden);
  // 自己算双击，不依赖 DOM 的 dblclick：实测在 Electron 里用合成事件/远程调试
  // 触发时 dblclick 根本不派发（两次 click 的 detail 已经是 1、2），真实双击
  // 也容易被第一次点击引起的重排打断。
  const lastClickRef = useRef(0);
  if (hidden || !dot.ready) return null;

  const handleClick = () => {
    if (dot.suppressClick()) return;
    const now = Date.now();
    if (now - lastClickRef.current < DOUBLE_CLICK_MS) {
      lastClickRef.current = 0;
      // 两次点击各切换一次，互相抵消；再顺手复位到默认角落。
      onToggle();
      dot.reset();
      return;
    }
    lastClickRef.current = now;
    onToggle();
  };

  const label = collapsed ? '展开主播管理栏' : '收起主播管理栏';
  return (
    <>
      {/*
        拖拽遮罩：视频区是 <webview>，指针移到它上方后事件就被访客进程吃掉了，
        宿主页面连 pointer capture 都收不到，浮钮会卡住不跟手。这层透明遮罩只在
        拖拽期间存在，把指针事件留在宿主页面；松手立刻撤掉，平时不存在，所以
        不会像旧热区那样挡视频的点击。
      */}
      {dot.dragging && <div className="sidebar-drag-shield" aria-hidden="true" />}
      <button
        type="button"
        className="sidebar-dot"
        style={{ left: dot.left, top: dot.top, width: dot.size, height: dot.size }}
        {...dot.handlers}
        onClick={handleClick}
        title={`${label}（可拖动，双击复位）`}
        aria-label={label}
        aria-expanded={!collapsed}
      >
        {collapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
      </button>
    </>
  );
}