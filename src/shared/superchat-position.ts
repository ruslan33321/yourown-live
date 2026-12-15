export interface SuperChatPosition {
  // Fraction of the available travel, so an edge stays pinned after a resize.
  x: number;
  y: number;
  locked: boolean;
}

export function parseSuperChatPosition(raw: string | null): SuperChatPosition {
  if (raw) {
    try {
      const { x, y, locked } = JSON.parse(raw);
      if (Number.isFinite(x) && x >= 0 && x <= 1 &&
          Number.isFinite(y) && y >= 0 && y <= 1 && typeof locked === 'boolean') {
        return { x, y, locked };
      }
    } catch {
      // Use the default for damaged or incompatible local preferences.
    }
  }
  return { x: 1, y: 0, locked: false };
}

export function layoutSuperChat(position: SuperChatPosition, w: number, h: number) {
  const width = Math.min(122, w);
  const height = Math.min(26, h);
  const gutter = Math.min(10, (w - width) / 2);
  // Reserve the pane toolbar and playback controls even while they fade out.
  const topInset = Math.min(46, (h - height) * 0.45);
  const bottomInset = Math.min(58, (h - height) * 0.55);
  const travelX = w - width - 2 * gutter;
  const travelY = Math.max(0, h - height - topInset - bottomInset);
  const left = gutter + position.x * travelX;
  const top = topInset + position.y * travelY;
  const pillsOnLeft = position.x >= 0.5;
  const pillSpace = Math.max(0, (pillsOnLeft ? left : w - left - width) - gutter - 5);

  const above = top - 6 - topInset;
  const below = h - bottomInset - top - height - 6;
  const opensUp = above > below;
  const panelWidth = Math.min(320, w - 2 * gutter);
  const panelLeft = gutter + position.x * (w - 2 * gutter - panelWidth);
  // In short panes, the history drawer can use the toolbar area (hidden while open).
  const inlineToast = Math.max(above, below) < 96;
  const panelHeight = inlineToast ? Math.max(0, h - bottomInset - 6) : Math.max(above, below);
  const panelTop = inlineToast ? 6 : opensUp ? topInset : top + height + 6;
  const toastWidth = Math.min(286, inlineToast ? pillSpace : panelWidth);
  const toastLeft = inlineToast
    ? (pillsOnLeft ? left - 5 - toastWidth : left + width + 5)
    : gutter + position.x * (w - 2 * gutter - toastWidth);
  return {
    left, top, width, height, travelX, travelY, pillsOnLeft, pillSpace,
    panelLeft, panelTop, panelHeight, panelWidth, opensUp, inlineToast, toastLeft, toastWidth,
  };
}

export function moveSuperChat(
  start: SuperChatPosition,
  bounds: ReturnType<typeof layoutSuperChat>,
  dx: number,
  dy: number
): SuperChatPosition {
  if (start.locked) return start;
  const move = (value: number, delta: number, travel: number) =>
    travel > 0 ? Math.max(0, Math.min(1, value + delta / travel)) : value;
  return { x: move(start.x, dx, bounds.travelX), y: move(start.y, dy, bounds.travelY), locked: false };
}
