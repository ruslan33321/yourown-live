import type { LayoutMode } from './types';

export interface PaneRect {
  left: string;
  top: string;
  width: string;
  height: string;
}

/** 分屏之间的间隙，与改造前 .split-grid 的 gap 一致。 */
export const PANE_GAP_PX = 8;

/**
 * 在两段式布局里，第 index 段（0 或 1）沿某个轴的位置与长度。
 * 总长按百分比计算，再扣掉一个间隙：共 N 段就有 N-1 个间隙。
 * index 0: left=0,          size=calc(ratio% - gap*(N-1)/N)
 * index 1: left=calc(ratio% + gap), size=calc((100-ratio)% - gap*(N-1)/N)
 */
function segment(index: 0 | 1, ratio: number, gapPx: number): { offset: string; size: string } {
  // 两段各占 ratio / (100-ratio) 的比例，但每段收窄 gap/2，
  // 第二段再向右（下）挪 gap/2 —— 于是两段之间恰好是 gapPx，
  // 两段宽度之和 + gapPx 正好等于容器宽度。
  const basis = index === 0 ? ratio : 100 - ratio;
  const halfGap = gapPx / 2;
  const offset = index === 0 ? '0px' : `calc(${ratio}% + ${halfGap}px)`;
  return { offset, size: `calc(${basis}% - ${halfGap}px)` };
}

/**
 * 分屏在给定布局下的可视矩形。
 * 返回 null 表示该槽位在当前布局下不可见 —— 调用方应保留节点但不显示。
 *
 * 位置只由 slotIndex 决定，与分屏内容无关；互换时两个分屏的 slotIndex 对调，
 * 于是只改变 style 而不移动 DOM 节点，webview 的 guest 因此不会被重建。
 */
export function slotRect(
  layout: LayoutMode,
  slotIndex: number,
  colRatio: number,
  rowRatio: number,
  gapPx: number = PANE_GAP_PX
): PaneRect | null {
  if (!Number.isInteger(slotIndex) || slotIndex < 0) return null;
  const FULL = '100%';

  switch (layout) {
    case '1x1':
      if (slotIndex > 0) return null;
      return { left: '0px', top: '0px', width: FULL, height: FULL };

    case '1x2': {
      if (slotIndex > 1) return null;
      const col = segment(slotIndex as 0 | 1, colRatio, gapPx);
      return { left: col.offset, top: '0px', width: col.size, height: FULL };
    }

    case '2x1': {
      if (slotIndex > 1) return null;
      const row = segment(slotIndex as 0 | 1, rowRatio, gapPx);
      return { left: '0px', top: row.offset, width: FULL, height: row.size };
    }

    case '1+2': {
      if (slotIndex > 2) return null;
      const col = segment(slotIndex === 0 ? 0 : 1, colRatio, gapPx);
      if (slotIndex === 0) {
        return { left: col.offset, top: '0px', width: col.size, height: FULL };
      }
      const row = segment((slotIndex - 1) as 0 | 1, rowRatio, gapPx);
      return { left: col.offset, top: row.offset, width: col.size, height: row.size };
    }

    case '2x2': {
      if (slotIndex > 3) return null;
      const col = segment((slotIndex % 2) as 0 | 1, colRatio, gapPx);
      const row = segment((slotIndex < 2 ? 0 : 1) as 0 | 1, rowRatio, gapPx);
      return { left: col.offset, top: row.offset, width: col.size, height: row.size };
    }

    default:
      return null;
  }
}