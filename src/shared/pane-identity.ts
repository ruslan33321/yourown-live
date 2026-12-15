export interface UidBearing { uid?: unknown }

function pickUid(candidate: unknown): string {
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : '';
}

/**
 * 给每个分屏补齐稳定身份 uid。
 * - 缺失、空串、非字符串、或与前面重复的 uid 会重新生成
 * - 已存在且唯一的 uid 原样保留（保证幂等，重启后身份不漂移）
 * - 返回新数组，不修改入参
 */
export function ensurePaneUids<T>(panes: T[]): Array<T & { uid: string }> {
  const used = new Set<string>();
  return panes.map((pane) => {
    const existing = pickUid((pane as UidBearing | null | undefined)?.uid);
    let uid = existing;
    while (!uid || used.has(uid)) {
      uid = crypto.randomUUID();
    }
    used.add(uid);
    return { ...pane, uid };
  });
}

/**
 * 交换两个分屏的内容。身份 uid 跟着内容一起走，**绝不重新生成**：
 * 主进程按 uid 记录制会话、按 uid 停录制，uid 一变录制就成了停不掉的孤儿；
 * 渲染层也用它作 React key，保证同一个面板换位后还是同一个实例。
 *
 * 但 uid 只是必要条件，不是充分条件：换位后数组顺序变了，React 会照旧把节点
 * 搬到父节点里另一个位置，Chromium 照样销毁重建访客进程（实测 guestId 2→3）。
 * 播放不中断靠的是渲染层**不按数组顺序渲染**（见 SplitGrid 的 renderedPanes），
 * 位置只交给 CSS order。
 *
 * slotIndex 一律按下标重新对齐（数组位置就是槽位），所以调用方不必先保证一致。
 * 下标相同、越界或槽位为空时原样返回入参（引用相等，调用方可据此跳过 setState）。
 */
export function swapPaneSlots<T extends { slotIndex: number }>(
  panes: T[],
  fromSlot: number,
  toSlot: number
): T[] {
  if (fromSlot === toSlot) return panes;
  if (!Number.isInteger(fromSlot) || !Number.isInteger(toSlot)) return panes;
  if (fromSlot < 0 || toSlot < 0 || fromSlot >= panes.length || toSlot >= panes.length) return panes;
  const from = panes[fromSlot];
  const to = panes[toSlot];
  if (!from || !to) return panes;
  const next = panes.slice();
  next[fromSlot] = { ...to, slotIndex: fromSlot };
  next[toSlot] = { ...from, slotIndex: toSlot };
  return next;
}

/**
 * 把存档里的分屏与默认值合并：默认值兜底缺失字段，位置决定 slotIndex，最后补齐 uid。
 * slotIndex 一律以数组下标为准，忽略存档里的旧值。
 */
export function mergeLoadedPanes<T extends { slotIndex?: number; uid?: string }>(
  saved: T[],
  defaults: Array<{ slotIndex: number }>
): Array<T & { slotIndex: number; uid: string }> {
  const merged = saved.map((pane, idx) => ({
    ...defaults[idx],
    ...pane,
    slotIndex: idx,
  })) as Array<T & { slotIndex: number }>;
  return ensurePaneUids(merged);
}
