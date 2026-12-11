/**
 * Drives the running app over CDP to verify the bottom-left sidebar hotzone:
 * hidden by default, revealed on hover, clickable, and gone once expanded.
 *
 *   electron . --remote-debugging-port=9333 &
 *   node scripts/test-hotzone-ui.mjs <wsUrl>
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
    throw new Error(result.exceptionDetails.text + ' ' + JSON.stringify(result.exceptionDetails.exception?.description || ''));
  }
  return result.result.value;
}

(async () => {
  const cdp = await connect(WS_URL);
  await cdp.send('Runtime.enable');
  await cdp.send('DOM.enable');

  const log = (...a) => console.log('[ui]', ...a);

  // 0. Normalise the starting state: the test both begins and ends expanded.
  const startedCollapsed = await evaluate(
    cdp,
    `!!document.querySelector('.sidebar-shell.collapsed')`
  );
  if (startedCollapsed) {
    await evaluate(
      cdp,
      `(() => { const b = document.querySelector('.sidebar-hotzone'); b?.click(); return !!b; })()`
    );
    await sleep(600);
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 700, y: 400, buttons: 0 });
  await sleep(300);

  // 1. Sidebar expanded initially?
  let state = await evaluate(cdp, `JSON.stringify({
    hasHotzone: !!document.querySelector('.sidebar-hotzone-region'),
    sidebarCollapsed: !!document.querySelector('.sidebar-shell.collapsed'),
    width: document.querySelector('.sidebar-shell')?.getBoundingClientRect().width
  })`);
  log('initial:', state);

  // 2. Collapse the sidebar via the top-left button
  await evaluate(cdp, `(() => {
    const btn = [...document.querySelectorAll('.tb-btn')].find(b => /主播/.test(b.getAttribute('aria-label') || ''));
    if (!btn) return 'no-topbar-toggle';
    btn.click();
    return 'clicked';
  })()`);
  await sleep(600);

  // Park the pointer well away from the corner: the hotzone is revealed by
  // hover, so a leftover cursor position would make "hidden by default" fail.
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 700, y: 400, buttons: 0 });
  await sleep(400);

  state = await evaluate(cdp, `JSON.stringify({
    hasHotzone: !!document.querySelector('.sidebar-hotzone-region'),
    sidebarCollapsed: !!document.querySelector('.sidebar-shell.collapsed'),
    hotzoneOpacity: getComputedStyle(document.querySelector('.sidebar-hotzone')).opacity,
    hotzonePointerEvents: getComputedStyle(document.querySelector('.sidebar-hotzone')).pointerEvents,
    regionRect: (() => { const r = document.querySelector('.sidebar-hotzone-region')?.getBoundingClientRect(); return r ? {left: Math.round(r.left), bottom: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height)} : null; })()
  })`);
  log('collapsed:', state);

  const parsed = JSON.parse(state);
  addResult('hotzone exists when collapsed', parsed.hasHotzone === true);
  addResult('sidebar reports collapsed', parsed.sidebarCollapsed === true);
  addResult('hotzone invisible by default', parsed.hotzoneOpacity === '0');
  addResult('hidden hotzone ignores pointer', parsed.hotzonePointerEvents === 'none');

  // 3. Simulate hover over the region using CDP Input
  if (parsed.regionRect) {
    const x = parsed.regionRect.left + parsed.regionRect.w / 2;
    const y = parsed.regionRect.bottom - parsed.regionRect.h / 2;
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 });
    await sleep(400);
    const hovered = await evaluate(cdp, `getComputedStyle(document.querySelector('.sidebar-hotzone')).opacity`);
    log('after hover, opacity =', hovered);
    addResult('hotzone fades in on hover', hovered === '1');

    // 4. Click it and confirm the sidebar returns. Target the button itself,
    // not the middle of the hover region: the button sits at the bottom edge.
    const btn = JSON.parse(
      await evaluate(
        cdp,
        `JSON.stringify((() => { const r = document.querySelector('.sidebar-hotzone').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })())`
      )
    );
    log('clicking button at', btn.x, btn.y);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: btn.x, y: btn.y, buttons: 0 });
    await sleep(200);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: btn.x, y: btn.y, button: 'left', buttons: 1, clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: btn.x, y: btn.y, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(700);
    const after = await evaluate(cdp, `JSON.stringify({
      expanded: !document.querySelector('.sidebar-shell.collapsed'),
      hotzoneGone: !document.querySelector('.sidebar-hotzone-region'),
      width: Math.round(document.querySelector('.sidebar-shell').getBoundingClientRect().width)
    })`);
    log('after click:', after);
    const p2 = JSON.parse(after);
    addResult('clicking hotzone re-expands sidebar', p2.expanded === true);
    addResult('hotzone disappears when expanded', p2.hotzoneGone === true);
    addResult('sidebar has width again', p2.width > 100);
  }

  // 5. Does the hotzone overlay the video? Compare region vs split grid
  const overlap = await evaluate(cdp, `(() => {
    const btn = [...document.querySelectorAll('.tb-btn')].find(b => (b.getAttribute('aria-label')||'').includes('主播'));
    btn?.click();
    return 'ok';
  })()`);
  await sleep(600);
  const geo = await evaluate(cdp, `JSON.stringify({
    region: (() => { const r = document.querySelector('.sidebar-hotzone-region').getBoundingClientRect(); return {x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height)}; })(),
    grid: (() => { const g = document.querySelector('.split-grid'); if (!g) return null; const r = g.getBoundingClientRect(); return {x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height)}; })(),
    viewport: {w: innerWidth, h: innerHeight}
  })`);
  log('geometry:', geo);

  function addResult(name, ok) {
    console.log(ok ? 'PASS' : 'FAIL', '-', name);
    if (!ok) process.exitCode = 1;
  }

  cdp.close();
  process.exit(process.exitCode || 0);
})().catch((e) => {
  console.error('ERROR', e.message);
  process.exit(1);
});
