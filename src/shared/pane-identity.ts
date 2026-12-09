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
