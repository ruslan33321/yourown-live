import type { LayoutMode } from './types';

export interface PaneRect {
  left: string;
  top: string;
  width: string;
  height: string;
}

const pct = (n: number): string => `${n}%`;

/**
 * 分屏在给定布局下的可视矩形（百分比，基于 .split-grid 容器）。
 * 返回 null 表示该槽位在当前布局下不可见 —— 调用方应保留节点但不显示。
 *
 * 位置只由 slotIndex 决定，与分屏内容无关；互换时两个分屏的 slotIndex 对调，
 * 于是只改变 style 而不移动 DOM 节点，webview 的 guest 因此不会被重建。
 */
export function slotRect(
  layout: LayoutMode,
  slotIndex: number,
  colRatio: number,
  rowRatio: number
): PaneRect | null {
  if (!Number.isInteger(slotIndex) || slotIndex < 0) return null;

  switch (layout) {
    case '1x1':
      if (slotIndex > 0) return null;
      return { left: '0%', top: '0%', width: '100%', height: '100%' };

    case '1x2': {
      if (slotIndex > 1) return null;
      const left = slotIndex === 0 ? 0 : colRatio;
      const width = slotIndex === 0 ? colRatio : 100 - colRatio;
      return { left: pct(left), top: '0%', width: pct(width), height: '100%' };
    }

    case '2x1': {
      if (slotIndex > 1) return null;
      const top = slotIndex === 0 ? 0 : rowRatio;
      const height = slotIndex === 0 ? rowRatio : 100 - rowRatio;
      return { left: '0%', top: pct(top), width: '100%', height: pct(height) };
    }

    case '1+2': {
      if (slotIndex > 2) return null;
      if (slotIndex === 0) {
        return { left: '0%', top: '0%', width: pct(colRatio), height: '100%' };
      }
      const top = slotIndex === 1 ? 0 : rowRatio;
      return {
        left: pct(colRatio),
        top: pct(top),
        width: pct(100 - colRatio),
        height: pct(rowRatio),
      };
    }

    case '2x2': {
      if (slotIndex > 3) return null;
      const left = slotIndex % 2 === 0 ? 0 : colRatio;
      const top = slotIndex < 2 ? 0 : rowRatio;
      return {
        left: pct(left),
        top: pct(top),
        width: pct(colRatio),
        height: pct(rowRatio),
      };
    }

    default:
      return null;
  }
}
