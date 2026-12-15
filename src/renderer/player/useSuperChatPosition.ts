import { useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import {
  layoutSuperChat, moveSuperChat, parseSuperChatPosition, type SuperChatPosition,
} from '../../shared/superchat-position';

function loadPosition(key: string) {
  try {
    return parseSuperChatPosition(window.localStorage.getItem(key));
  } catch {
    return parseSuperChatPosition(null);
  }
}

export function useSuperChatPosition(
  playerRef: RefObject<HTMLDivElement | null>,
  slotIndex: number,
  visible: boolean,
  draggable = true,
) {
  const key = `yourownlive:sc-position:${slotIndex}`;
  const [position, setPosition] = useState(() => draggable ? loadPosition(key) : parseSuperChatPosition(null));
  const [size, setSize] = useState({ width: 0, height: 0 });
  const layout = layoutSuperChat(position, size.width, size.height);
  const drag = useRef<{
    id: number;
    x: number;
    y: number;
    start: SuperChatPosition;
  } | null>(null);
  const moved = useRef(false);

  useLayoutEffect(() => {
    const player = playerRef.current;
    if (!visible || !player) return;
    const measure = () => setSize({ width: player.clientWidth, height: player.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(player);
    return () => {
      observer.disconnect();
      drag.current = null;
    };
  }, [playerRef, visible]);

  function save(next: SuperChatPosition) {
    setPosition(next);
    try {
      window.localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Keep the new position for this session if storage is unavailable.
    }
  }

  function begin(e: PointerEvent<HTMLButtonElement>) {
    if (!e.isPrimary || e.button !== 0) return;
    moved.current = false;
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, start: position };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function update(e: PointerEvent<HTMLButtonElement>, finish: boolean) {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    if (finish) drag.current = null;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!moved.current && Math.hypot(dx, dy) < 4) return;
    moved.current = true;
    if (d.start.locked) return;
    const next = moveSuperChat(d.start, layout, dx, dy);
    if (finish) save(next);
    else setPosition(next);
  }

  function cancel(e: PointerEvent<HTMLButtonElement>) {
    if (drag.current?.id !== e.pointerId) return;
    setPosition(drag.current.start);
    drag.current = null;
  }

  return {
    layout,
    locked: position.locked,
    toggleLock: () => save({ ...position, locked: !position.locked }),
    suppressClick: () => moved.current,
    handlers: {
      onPointerDown: begin,
      onPointerMove: (e: PointerEvent<HTMLButtonElement>) => update(e, false),
      onPointerUp: (e: PointerEvent<HTMLButtonElement>) => update(e, true),
      onPointerCancel: cancel,
      onLostPointerCapture: cancel,
    },
  };
}
