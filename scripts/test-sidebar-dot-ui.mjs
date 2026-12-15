/**
 * Drives the running app over CDP to verify the draggable sidebar dot.
 *
 * What used to be a 132×96 invisible hotzone is now a single 32px dot: only the
 * dot receives pointer events, it sits clear of the player's bottom controls, it
 * can be dragged anywhere in the video area, and it remembers where you put it.
 * The old hotzone swallowed clicks meant for web players' progress bars, so this
 * script also asserts that nothing else occupies that corner.
 *
 *   electron . --remote-debugging-port=9333 &
 *   node scripts/test-sidebar-dot-ui.mjs <wsUrl>
 *
 * Get the ws URL with:
 *   curl -s http://127.0.0.1:9333/json/list | grep webSocketDebuggerUrl
 */
const WS_URL = process.argv[2];

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    ws.onopen = () =>
      resolve({
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const msgId = ++id;
            pending.set(msgId, { res, rej });
            ws.send(JSON.stringify({ id: msgId, method, params }));
          });
        },
        close: () => ws.close(),
      });
    ws.onerror = reject;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
      }
    };
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.text +
        ' ' +
        JSON.stringify(result.exceptionDetails.exception?.description || '')
    );
  }
  return result.result.value;
}

const DOT_BOX = `(() => {
  const dot = document.querySelector('.sidebar-dot');
  if (!dot) return null;
  const r = dot.getBoundingClientRect();
  return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
})()`;

const GRID_BOX = `(() => {
  const grid = document.querySelector('.split-grid');
  if (!grid) return null;
  const r = grid.getBoundingClientRect();
  return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
})()`;

async function mouse(cdp, type, x, y, extra = {}) {
  await cdp.send('Input.dispatchMouseEvent', { type, x, y, ...extra });
}

async function dotCenter(cdp) {
  const box = JSON.parse(await evaluate(cdp, `JSON.stringify(${DOT_BOX})`));
  return box ? { x: box.x + box.w / 2, y: box.y + box.h / 2, box } : null;
}

(async () => {
  const cdp = await connect(WS_URL);
  await cdp.send('Runtime.enable');
  await cdp.send('DOM.enable');

  const log = (...a) => console.log('[ui]', ...a);
  function addResult(name, ok) {
    console.log(ok ? 'PASS' : 'FAIL', '-', name);
    if (!ok) process.exitCode = 1;
  }

  // 0. Normalise: start with the sidebar expanded.
  await mouse(cdp, 'mouseMoved', 700, 400, { buttons: 0 });
  await sleep(200);
  // 位置会被记住：上一次运行拖到哪儿，这一次开局就在哪儿。不清掉的话"默认在左下角"
  // 那几条会误报失败（以前靠每次换一个 user-data-dir 侥幸躲过）。
  const hadStoredPosition = await evaluate(
    cdp,
    `!!localStorage.getItem('yourownlive:sidebar-dot')`
  );
  if (hadStoredPosition) {
    log('clearing remembered dot position, reloading once');
    await evaluate(cdp, `localStorage.removeItem('yourownlive:sidebar-dot')`);
    await cdp.send('Page.enable').catch(() => {});
    await cdp.send('Page.reload').catch(() => {});
    await sleep(2500);
    await cdp.send('Runtime.enable').catch(() => {});
    await mouse(cdp, 'mouseMoved', 700, 400, { buttons: 0 });
    await sleep(200);
  }
  const startedCollapsed = await evaluate(
    cdp,
    `!!document.querySelector('.sidebar-shell.collapsed')`
  );
  if (startedCollapsed) {
    const center = await dotCenter(cdp);
    if (center) {
      await mouse(cdp, 'mousePressed', center.x, center.y, {
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await mouse(cdp, 'mouseReleased', center.x, center.y, {
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
      await sleep(600);
    }
  }

  // 1. The dot exists, the old hotzone does not, and nothing else eats clicks.
  const state = JSON.parse(
    await evaluate(
      cdp,
      `JSON.stringify({
        hasDot: !!document.querySelector('.sidebar-dot'),
        hasHotzone: !!document.querySelector('.sidebar-hotzone-region'),
        insideGrid: !!document.querySelector('.split-grid .sidebar-dot'),
        idleOpacity: (() => { const d = document.querySelector('.sidebar-dot'); return d ? getComputedStyle(d).opacity : null; })(),
        pointerEvents: (() => { const d = document.querySelector('.sidebar-dot'); return d ? getComputedStyle(d).pointerEvents : null; })()
      })`
    )
  );
  log('initial:', state);
  addResult('dot exists', state.hasDot === true);
  addResult('old hotzone is gone', state.hasHotzone === false);
  addResult('dot lives inside the video area', state.insideGrid === true);
  addResult('dot is interactive', state.pointerEvents !== 'none');
  addResult('dot idles translucent', Number(state.idleOpacity) < 0.8);

  // 2. Geometry: inside the grid, and clear of the bottom control strip.
  const geo = JSON.parse(
    await evaluate(
      cdp,
      `JSON.stringify({ dot: ${DOT_BOX}, grid: ${GRID_BOX}, viewport: { w: innerWidth, h: innerHeight } })`
    )
  );
  log('geometry:', geo);
  const { dot, grid } = geo;
  if (dot && grid) {
    addResult(
      'dot is inside the grid horizontally',
      dot.x >= grid.x && dot.x + dot.w <= grid.x + grid.w
    );
    addResult(
      'dot is inside the grid vertically',
      dot.y >= grid.y && dot.y + dot.h <= grid.y + grid.h
    );
    const gapToBottom = grid.y + grid.h - (dot.y + dot.h);
    addResult(
      `dot keeps clear of the player control strip (gap ${gapToBottom}px)`,
      gapToBottom >= 60
    );
  }

  // 3. Hover wakes it up.
  const before = await dotCenter(cdp);
  if (before) {
    await mouse(cdp, 'mouseMoved', before.x, before.y, { buttons: 0 });
    await sleep(300);
    const hoveredOpacity = await evaluate(
      cdp,
      `getComputedStyle(document.querySelector('.sidebar-dot')).opacity`
    );
    log('hover opacity =', hoveredOpacity);
    addResult('dot becomes fully visible on hover', Number(hoveredOpacity) >= 0.95);
  }

  // 4. Drag it up and to the right; the position must stick.
  const drag = await dotCenter(cdp);
  if (drag) {
    const targetX = Math.round(drag.x + 220);
    const targetY = Math.round(drag.y - 160);
    await mouse(cdp, 'mousePressed', drag.x, drag.y, {
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    for (let step = 1; step <= 6; step += 1) {
      await mouse(
        cdp,
        'mouseMoved',
        Math.round(drag.x + ((targetX - drag.x) * step) / 6),
        Math.round(drag.y + ((targetY - drag.y) * step) / 6),
        { button: 'left', buttons: 1 }
      );
      await sleep(40);
    }
    await mouse(cdp, 'mouseReleased', targetX, targetY, {
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    await sleep(400);

    const afterDrag = await dotCenter(cdp);
    log('after drag:', afterDrag?.box);
    const moved =
      afterDrag &&
      (Math.abs(afterDrag.box.x - drag.box.x) > 40 || Math.abs(afterDrag.box.y - drag.box.y) > 40);
    addResult('dot can be dragged', Boolean(moved));

    const stored = await evaluate(cdp, `localStorage.getItem('yourownlive:sidebar-dot')`);
    log('stored position:', stored);
    addResult('position is persisted', typeof stored === 'string' && stored.includes('"x"'));

    // 拖拽不能被误判成点击。
    const ariaExpanded = await evaluate(
      cdp,
      `document.querySelector('.sidebar-dot')?.getAttribute('aria-expanded')`
    );
    addResult('drag does not toggle the sidebar', ariaExpanded === 'true');
  }

  // 4.5 Losing focus mid-drag must release the shield. Dragging out of the window and
  // releasing there means the host never gets a pointerup; without a fallback the
  // shield stays and the video area stops taking clicks (exactly the bug we removed).
  const focusDrag = await dotCenter(cdp);
  if (focusDrag) {
    await mouse(cdp, 'mousePressed', focusDrag.x, focusDrag.y, {
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await mouse(cdp, 'mouseMoved', focusDrag.x + 30, focusDrag.y - 30, {
      button: 'left',
      buttons: 1,
    });
    await sleep(150);
    addResult(
      'shield appears while dragging',
      (await evaluate(cdp, `!!document.querySelector('.sidebar-drag-shield')`)) === true
    );
    await evaluate(cdp, `window.dispatchEvent(new Event('blur'))`);
    await sleep(250);
    const released = JSON.parse(
      await evaluate(
        cdp,
        `JSON.stringify({
          shield: !!document.querySelector('.sidebar-drag-shield'),
          dot: ${DOT_BOX}
        })`
      )
    );
    log('after blur:', released);
    addResult('blur releases the drag shield', released.shield === false);
    addResult(
      'blur puts the dot back where it was',
      Boolean(released.dot) &&
        Math.abs(released.dot.x - focusDrag.box.x) <= 2 &&
        Math.abs(released.dot.y - focusDrag.box.y) <= 2
    );
    await mouse(cdp, 'mouseReleased', focusDrag.x, focusDrag.y, {
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    await sleep(200);
  }

  // 5. A plain click still toggles, and the dot stays available when collapsed.
  const click = await dotCenter(cdp);
  if (click) {
    await mouse(cdp, 'mousePressed', click.x, click.y, {
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await mouse(cdp, 'mouseReleased', click.x, click.y, {
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    await sleep(600);
    const collapsed = JSON.parse(
      await evaluate(
        cdp,
        `JSON.stringify({
          collapsed: !!document.querySelector('.sidebar-shell.collapsed'),
          dotStillThere: !!document.querySelector('.sidebar-dot'),
          ariaExpanded: document.querySelector('.sidebar-dot')?.getAttribute('aria-expanded')
        })`
      )
    );
    log('after click:', collapsed);
    addResult('click collapses the sidebar', collapsed.collapsed === true);
    addResult('dot stays available while collapsed', collapsed.dotStillThere === true);
    addResult('dot reports collapsed state', collapsed.ariaExpanded === 'false');
  }

  // 6. Double-click resets to the default corner (the two toggles cancel out).
  const dbl = await dotCenter(cdp);
  if (dbl) {
    await mouse(cdp, 'mousePressed', dbl.x, dbl.y, {
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await mouse(cdp, 'mouseReleased', dbl.x, dbl.y, {
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    await mouse(cdp, 'mousePressed', dbl.x, dbl.y, {
      button: 'left',
      buttons: 1,
      clickCount: 2,
    });
    await mouse(cdp, 'mouseReleased', dbl.x, dbl.y, {
      button: 'left',
      buttons: 0,
      clickCount: 2,
    });
    await sleep(500);
    const reset = JSON.parse(
      await evaluate(cdp, `JSON.stringify({ dot: ${DOT_BOX}, grid: ${GRID_BOX} })`)
    );
    log('after reset:', reset);
    if (reset.dot && reset.grid) {
      const gap = reset.grid.y + reset.grid.h - (reset.dot.y + reset.dot.h);
      addResult('double-click resets to the bottom-left corner', reset.dot.x - reset.grid.x <= 40);
      addResult(`reset position still clears the control strip (gap ${gap}px)`, gap >= 60);
    }
  }

  cdp.close();
  process.exit(process.exitCode || 0);
})().catch((e) => {
  console.error('ERROR', e.message);
  process.exit(1);
});