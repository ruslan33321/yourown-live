const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const { test } = require('node:test');
const { createRequire } = require('node:module');
const ts = require('typescript');
const { CastServer } = require('../dist-electron/main/cast-server.js');

const root = path.resolve(__dirname, '..');

function loadSource(relativePath, replacements = {}, globals = {}) {
  const file = path.join(root, 'src', relativePath);
  const localRequire = createRequire(file);
  const module = { exports: {} };
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  const scopedRequire = id => {
    if (Object.hasOwn(replacements, id)) return replacements[id];
    if (id.startsWith('../shared/') || id.startsWith('../../shared/')) {
      return require(path.join(root, 'dist-electron', 'shared', path.basename(id) + '.js'));
    }
    return localRequire(id);
  };
  new Function('require', 'module', 'exports', ...Object.keys(globals), outputText)(
    scopedRequire, module, module.exports, ...Object.values(globals),
  );
  return module.exports;
}

const {
  PAD_WORKSPACE_KEY, buildPadRestoreSlots, computePadEffectiveMuted, loadPadWorkspace,
  normalizePadLayoutTransition, sanitizePadWorkspace, savePadWorkspace,
} = loadSource('pad/pad-storage.ts');
const { getPadSuspendDelay, isPadPlaybackSuspended, isSamePadPlaybackTarget, matchesPadLease } = loadSource('pad/pad-playback.ts');

test('工作区保存安全槽位引用和布局偏好，并剔除未声明字段', () => {
  const ref = { kind: 'room', platform: 'xiaohongshu', roomId: '12345678901234', roomRef: 'a'.repeat(32) };
  const workspace = {
    layout: 'stage', stageDockCount: 9, stageMainSlotIndex: 2, stageRowRatio: 91, splitRatio: 12,
    danmakuMode: 'chat', danmakuBlockKeywords: [' 剧透 ', '剧透'],
    slots: [
      { playRef: { ...ref, url: 'https://example.test/raw', hostId: 'private', xsec_token: 'private' },
        preferredQualityId: 'source', preferredLineId: 'https://example.test/raw', volume: 5, accountHint: 'private' },
      { playRef: { kind: 'channel', channelId: 'favourite', accountHint: 'private' }, volume: -1, muted: true, fitMode: 'cover' },
      { playRef: { kind: 'room', platform: 'web', roomId: 'home' }, url: 'https://example.test/' },
      { playRef: { kind: 'channel', channelId: 'excess' } },
    ],
  };
  let entry;
  const storage = {
    setItem(key, value) { entry = { key, value }; },
    getItem(key) { assert.equal(key, entry.key); return entry.value; },
  };
  savePadWorkspace(workspace, storage);
  assert.equal(entry.key, PAD_WORKSPACE_KEY);
  assert.doesNotMatch(entry.value, /"url"|hostId|accountHint|xsec_token|private|https:/);
  const loaded = loadPadWorkspace(storage);
  assert.equal(loaded.stageDockCount, 2);
  assert.equal(loaded.stageMainSlotIndex, 2);
  assert.equal(loaded.stageRowRatio, 85);
  assert.equal(loaded.splitRatio, 25);
  assert.equal(loaded.danmakuMode, 'chat');
  assert.deepEqual(loaded.danmakuBlockKeywords, ['剧透']);
  assert.equal(loaded.slots.length, 3);
  assert.deepEqual(loaded.slots[0].playRef, ref);
  assert.equal(loaded.slots[0].preferredQualityId, 'source');
  assert.equal(loaded.slots[0].preferredLineId, undefined);
  assert.equal(loaded.slots[0].volume, 1);
  assert.equal(loaded.slots[1].volume, 0);
  assert.equal(loaded.slots[1].fitMode, 'cover');
  assert.equal(loaded.slots[2].playRef, null);
  assert.equal(sanitizePadWorkspace({ stageDockCount: -2 }).stageDockCount, 1);
  assert.equal(loadPadWorkspace({ getItem: () => '{bad json' }).layout, 'single');
});

test('缩小布局归一化主屏与独听，恢复最多三个互异槽位并跳过已删除频道', () => {
  const playRef = channelId => ({ kind: 'channel', channelId });
  const workspace = sanitizePadWorkspace({
    layout: 'stage', stageDockCount: 2, stageMainSlotIndex: 2, soloSlotIndex: 2,
    slots: ['a', 'deleted', 'c'].map((id, slotIndex) => ({ slotIndex: 2, playRef: playRef(id), muted: slotIndex !== 0 })),
  });
  assert.deepEqual([0, 1, 2].map(index => computePadEffectiveMuted(workspace, index)), [true, true, false]);
  assert.deepEqual([0, 1, 2].map(index => computePadEffectiveMuted({ ...workspace, globalMuted: true }, index)), [true, true, true]);
  const next = normalizePadLayoutTransition(workspace, 'stage', 1);
  assert.equal(next.stageMainSlotIndex, 0);
  assert.equal(next.soloSlotIndex, null);
  assert.equal(computePadEffectiveMuted(next, 0), false);
  assert.equal(computePadEffectiveMuted(next, 2), true);
  assert.deepEqual(buildPadRestoreSlots(workspace).map(slot => slot.slotIndex), [0, 1, 2]);
  const available = new Set(['a', 'c']);
  assert.equal(sanitizePadWorkspace(workspace, available).slots[1].playRef, null);
  assert.deepEqual(buildPadRestoreSlots(workspace, available).map(slot => [slot.slotIndex, slot.playRef]), [[0, playRef('a')], [2, playRef('c')]]);
});

test('休眠采用较早到期的计时，恢复须等待健康的新媒体代次', () => {
  assert.equal(getPadSuspendDelay(2000, 1000, null), 9000);
  assert.equal(getPadSuspendDelay(2000, null, 500), 6500);
  assert.equal(getPadSuspendDelay(2000, 0, 1500), 7500);
  assert.equal(getPadSuspendDelay(12_000, 0, 8000), 0);
  assert.equal(getPadSuspendDelay(12_000, null, null), null);

  const stream = { status: 'live', playbackIntent: 'active', mediaEpoch: 5, hlsProxyUrl: '/cast/media/test.m3u8' };
  assert.equal(isPadPlaybackSuspended(stream, null), false);
  assert.equal(isPadPlaybackSuspended({ ...stream, playbackIntent: 'suspended' }, null), true);
  assert.equal(isPadPlaybackSuspended(stream, 5), true);
  assert.equal(isPadPlaybackSuspended({ ...stream, mediaEpoch: 4 }, 5), true);
  assert.equal(isPadPlaybackSuspended({ ...stream, mediaEpoch: 6, hlsProxyUrl: undefined }, 5), true);
  assert.equal(isPadPlaybackSuspended({ ...stream, mediaEpoch: 6, status: 'error' }, 5), true);
  assert.equal(isPadPlaybackSuspended({ ...stream, mediaEpoch: 6 }, 5), false);
});

test('同一频道补全长房号或删除收藏时保留暂停意图，切台时重置', () => {
  const before = { platform: 'bilibili', roomId: '12', playRef: { kind: 'channel', channelId: 'saved' } };
  const canonical = { ...before, roomId: '123456' };
  const unbookmarked = { ...canonical, playRef: { kind: 'room', platform: 'bilibili', roomId: '123456' } };
  assert.equal(isSamePadPlaybackTarget(before, canonical), true);
  assert.equal(isSamePadPlaybackTarget(canonical, unbookmarked), true);
  assert.equal(isSamePadPlaybackTarget(before, { ...canonical, playRef: { kind: 'channel', channelId: 'other' } }), false);
  assert.equal(isSamePadPlaybackTarget(before, undefined), false);
});

test('弹幕按租约代次和投递房间双重过滤，与媒体代次无关', () => {
  const stream = { mediaEpoch: 12, danmakuLeaseGeneration: 4, danmakuDeliveryRoomKey: 'bilibili:123' };
  assert.equal(matchesPadLease(stream, 4, 'bilibili:123'), true);
  assert.equal(matchesPadLease({ ...stream, mediaEpoch: 13 }, 4, 'bilibili:123'), true);
  assert.equal(matchesPadLease(stream, 3, 'bilibili:123'), false);
  assert.equal(matchesPadLease(stream, 4, 'bilibili:456'), false);
  assert.equal(matchesPadLease(undefined, 4, 'bilibili:123'), false);
});

function visit(node, predicate) {
  if (Array.isArray(node)) return node.flatMap(child => visit(child, predicate));
  if (!node?.props) return [];
  return [...(predicate(node) ? [node] : []), ...visit(node.props.children, predicate)];
}

const stubHooks = {
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useRef: current => ({ current }),
  useEffect: () => {},
  useLayoutEffect: () => {},
  useMemo: calculate => calculate(),
  useCallback: callback => callback,
  memo: component => component,
};
const noOp = () => {};

test('Pad 添加主播期间改选其他主播或关闭抽屉，迟到的响应不会抢占画面', async () => {
  for (const action of ['select', 'close', 'wait']) {
    const plays = [];
    const cleanups = [];
    const unmount = () => cleanups.splice(0).forEach(cleanup => cleanup?.());
    const effect = setup => cleanups.push(setup());
    let finishAdd;
    const values = [];
    let cursor = 0;
    const { PadSidebarDrawer } = loadSource('pad/PadSidebarDrawer.tsx', {
      react: {
        ...stubHooks, useEffect: effect, useLayoutEffect: effect,
        useState(initial) {
          const index = cursor++;
          return [values[index] ?? initial, value => { values[index] = value; }];
        },
      },
      './pad-api': {
        makePadCommandId: () => 'add',
        padFetch: () => new Promise(resolve => { finishAdd = resolve; }),
      },
    }, { window: { addEventListener: noOp, removeEventListener: noOp } });
    const channel = { id: 'B', platform: 'douyin', roomId: '1002', name: 'B', group: '综合' };
    const render = () => PadSidebarDrawer({
      connection: { library: { channels: [channel], customGroups: [], hiddenDefaultGroups: [] }, statuses: {} },
      activeSlot: 0, visibleCount: 1, onClose: unmount,
      onPlay: (slot, item) => { plays.push([slot, item.id]); unmount(); },
    });
    const form = tree => visit(tree, node => node.type === 'form')[0];
    visit(form(render()), node => node.type === 'input')[0].props.onChange({ target: { value: '1001' } });
    cursor = 0;
    const drawer = render();
    form(drawer).props.onSubmit({ preventDefault: noOp });
    if (action === 'select') visit(drawer, node => node.props.className === 'pad-channel-main')[0].props.onClick();
    if (action === 'close') visit(drawer, node => node.props['aria-label'] === '关闭主播库')[0].props.onClick();
    finishAdd({ ok: true, channel: { ...channel, id: 'A', roomId: '1001', name: 'A' } });
    await new Promise(setImmediate);
    assert.deepEqual(plays, action === 'select' ? [[0, 'B']] : action === 'close' ? [] : [[0, 'A']]);
  }
});

test('未配对的 Pad 在同一标签页收到扫码片段时发起配对', async () => {
  const handlers = new Map();
  const location = { hash: '', pathname: '/pad', search: '' };
  const values = [];
  const effects = [];
  const exchanged = [];
  let stateCursor = 0;
  let effectCursor = 0;
  let paired = false;
  const onPaired = () => { paired = true; };
  const { PadPairing } = loadSource('pad/PadPairing.tsx', {
    react: {
      ...stubHooks,
      useState(initial) {
        const index = stateCursor++;
        if (!Object.hasOwn(values, index)) values[index] = initial;
        return [values[index], next => { values[index] = typeof next === 'function' ? next(values[index]) : next; }];
      },
      useEffect(effect, deps) {
        const index = effectCursor++;
        const previous = effects[index];
        if (previous && deps.every((value, offset) => Object.is(value, previous.deps[offset]))) return;
        previous?.clean?.();
        effects[index] = { deps, clean: effect() };
      },
    },
    './pad-api': {
      exchangePadQr: async token => { exchanged.push(token); return { ok: true }; },
      padFetch: async () => ({ authenticated: exchanged.length === 1 }),
    },
  }, {
    location,
    history: { replaceState: () => { location.hash = ''; } },
    window: {
      addEventListener: (key, listener) => handlers.set(key, listener),
      removeEventListener: (key) => handlers.delete(key),
    },
  });
  function render() {
    stateCursor = effectCursor = 0;
    PadPairing({ onPaired });
  }
  render();
  await new Promise(setImmediate);
  assert.equal(paired, false);
  assert.deepEqual(exchanged, []);
  location.hash = '#pair=android-test';
  handlers.get('hashchange')();
  render();
  await new Promise(setImmediate);
  assert.deepEqual(exchanged, ['android-test']);
  assert.equal(location.hash, '');
  assert.equal(paired, true);
});

test('触控锁让播放器只保留解锁入口，双击与空格均失效', () => {
  const Overlay = () => null;
  const SuperChat = () => null;
  const { DirectPlayer } = loadSource('renderer/components/DirectPlayer.tsx', {
    react: stubHooks,
    'mpegts.js': {},
    '../player/huya-hevc-loader': {},
    './DanmakuOverlay': { DanmakuOverlay: Overlay },
    './DanmakuSettingsPopover': {},
    './SuperChatPanel': { SuperChatPanel: SuperChat },
  }, { window: {} });
  let fullscreen = 0;
  let changedPause = 0;
  let unlocked = 0;
  const props = { platform: 'bilibili', roomId: '123', muted: false, externalPaused: true, padMode: true,
    onReload: noOp, onToggleMute: noOp, onToggleFullscreen: () => fullscreen++, canControlVolume: false,
    onUserPausedChange: () => changedPause++, onToggleTouchLock: () => unlocked++ };
  const locked = DirectPlayer({ ...props, touchLocked: true });
  const tap = { stopPropagation: noOp };
  visit(locked, node => node.type === 'video')[0].props.onDoubleClick(tap);
  locked.props.onKeyDown({ ...tap, code: 'Space' });
  assert.equal(fullscreen, 0);
  assert.equal(changedPause, 0);
  assert.equal(visit(locked, node => node.props.className === 'direct-playback-center').length, 0);
  assert.equal(visit(locked, node => node.props.className === 'direct-controls-bar').length, 0);
  assert.equal(visit(locked, node => [Overlay, SuperChat].includes(node.type) && node.props.touchLocked).length, 2);
  const [unlock] = visit(locked, node => node.props.className === 'pad-unlock');
  unlock.props.onClick();
  assert.equal(unlocked, 1);

  const open = DirectPlayer(props);
  visit(open, node => node.type === 'video')[0].props.onDoubleClick(tap);
  assert.equal(fullscreen, 1);
  assert.equal(visit(open, node => node.props.className === 'direct-volume-slider').length, 0);
  assert.equal(visit(DirectPlayer({ ...props, canControlVolume: true }), node => node.props.className === 'direct-volume-slider').length, 1);
});

test('触控锁同时拦截导播升主屏、迷你聊天发送和醒目留言抽屉', () => {
  class VideoTarget {
    closest(selector) { return selector.includes('.direct-video') ? this : null; }
  }
  const { PadPaneCard } = loadSource('pad/PadPaneCard.tsx', {
    react: stubHooks,
    '../renderer/components/DirectPlayer': {},
    './pad-playback': loadSource('pad/pad-playback.ts'),
    './usePadPlayback': { usePadPlayback: () => ({ suspended: false }) },
  }, { Element: VideoTarget });
  const stream = { slotIndex: 1, status: 'offline', platform: 'bilibili', roomId: '123',
    playRef: { kind: 'channel', channelId: 'a' }, mediaEpoch: 3, qualities: [], lines: [] };
  let promoted = 0;
  const props = {
    slotIndex: 1, visible: true, dock: true, connection: {
      slots: [null, stream], slotsRef: { current: [null, stream] }, library: { channels: [] }, phase: 'connected',
    }, onPromote: () => promoted++, liveChannels: [],
  };
  const event = { target: new VideoTarget(), stopPropagation: noOp };
  PadPaneCard({ ...props, touchLocked: true }).props.onClickCapture(event);
  assert.equal(promoted, 0);
  PadPaneCard({ ...props, touchLocked: false }).props.onClickCapture(event);
  assert.equal(promoted, 1);

  const { DanmakuOverlay } = loadSource('renderer/components/DanmakuOverlay.tsx', {
    react: {
      ...stubHooks,
      useState: initial => initial === null ? [{ text: '复读内容' }, noOp] : stubHooks.useState(initial),
    },
    './SuperChatPanel': {},
  }, { window: {} });
  const overlayOpts = { enabled: true, mode: 'chat', slotIndex: 0, platform: 'bilibili',
    isPlatformLoggedIn: true, onSendDanmaku: noOp, sendState: 'idle' };
  const interactive = node => node.props['aria-label'] === '弹幕 +1' || node.props.className === 'danmaku-chat-composer';
  assert.equal(visit(DanmakuOverlay(overlayOpts), interactive).length, 2);
  assert.equal(visit(DanmakuOverlay({ ...overlayOpts, touchLocked: true }), interactive).length, 0);

  const now = Date.now();
  const sc = { id: 'sc1', platform: 'bilibili', roomKey: 'bilibili:123', user: '观众', text: '你好',
    price: 30, priceLabel: '¥30', ts: now, expiresAt: now + 30_000 };
  const { SuperChatPanel } = loadSource('renderer/components/SuperChatPanel.tsx', {
    '../player/useSuperChatPosition': loadSource('renderer/player/useSuperChatPosition.ts', { react: stubHooks }, { window: {} }),
    react: { ...stubHooks, useReducer: (_reduce, _initial, init) => {
      const before = init();
      return [{ ...before, drawerOpen: true, toastItem: sc, sc: { ...before.sc, items: [sc] } }, noOp];
    } },
  }, { window: {} });
  const panelOpts = { platform: 'bilibili', enabled: true, showSuperChat: true, slotIndex: 0, playerRef: { current: null } };
  const drawer = node => node.props['aria-label'] === '醒目留言历史';
  const row = node => node.props.className === 'sc-bar-row';
  const positionLock = node => node.props.className === 'sc-position-lock';
  const desktopPanel = SuperChatPanel(panelOpts);
  assert.ok(visit(desktopPanel, row)[0].props.style);
  assert.equal(visit(desktopPanel, positionLock).length, 1);
  const padPanel = SuperChatPanel({ ...panelOpts, padMode: true });
  assert.equal(visit(padPanel, drawer).length, 1);
  assert.equal(visit(padPanel, row)[0].props.style, undefined);
  assert.equal(visit(padPanel, positionLock).length, 0);
  const lockedPanel = SuperChatPanel({ ...panelOpts, padMode: true, touchLocked: true });
  assert.equal(visit(lockedPanel, drawer).length, 0);
  assert.equal(lockedPanel.props.inert, true);
  assert.equal(visit(lockedPanel, node => /展开醒目留言/.test(node.props['aria-label']))[0].props.disabled, true);
});

test('CastServer 正常发送生产 Pad HTML、Vite 依赖、主题样式和图标', async t => {
  let distDir = path.join(root, 'dist');
  if (!fs.existsSync(path.join(distDir, 'pad.html'))) {
    // pnpm test 也可直接在未构建的工作树运行。
    distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yourown-live-pad-dist-'));
    t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));
    const { build } = await import('vite');
    await build({ root, logLevel: 'error', build: { outDir: distDir } });
  }
  const server = new CastServer({
    distDir, getPersistedState: () => ({ settings: {}, channels: [] }),
    resolveStream: async () => { throw new Error('静态测试未请求播放'); },
    danmakuManager: { setCastCallbacks() {}, releaseReceiverLeases() {} },
    watchStatsTracker: { clearExternalLeases() {} },
  });
  server.httpServer = { close: done => done() };
  server.bindAddress = '127.0.0.1';
  server.actualPort = 19527;
  t.after(() => server.shutdown());

  const origin = 'http://127.0.0.1:19527';
  async function request(url) {
    const req = Object.assign(Readable.from([]), { url, method: 'GET', headers: { host: new URL(origin).host }, socket: {} });
    const buffers = [];
    const res = new Writable({ write(chunk, _encoding, done) { buffers.push(chunk); done(); } });
    res.writeHead = (code, headers) => { res.status = code; res.headers = headers; };
    const finish = once(res, 'finish');
    await server.handleHttpRequest(req, res);
    await finish;
    return { status: res.status, headers: res.headers, text: Buffer.concat(buffers).toString('utf8') };
  }

  const pad = await request('/pad');
  assert.equal(pad.status, 200);
  assert.equal(pad.text, fs.readFileSync(path.join(distDir, 'pad.html'), 'utf8'));
  assert.equal((await request('/pad.html')).text, pad.text);
  assert.match(pad.text, /viewport-fit=cover/);
  assert.match(pad.text, /id="pad-root"/);
  assert.equal(pad.headers['Cache-Control'], 'no-store');
  assert.equal((await request('/icon.png')).status, 200);
  const assets = [...pad.text.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map(match => match[1]);
  assert.ok(assets.some(asset => asset.endsWith('.js')) && assets.some(asset => asset.endsWith('.css')));
  const paths = new Set(assets.map(asset => new URL(asset, origin + '/pad').pathname));
  for (const asset of paths) {
    const response = await request(asset);
    assert.equal(response.status, 200, asset);
    assert.match(response.headers['Content-Type'], asset.endsWith('.css') ? /^text\/css/ : /javascript/);
    if (asset.endsWith('.js')) {
      for (const [, dependency] of response.text.matchAll(/(?:from|import)\s*["'](\.\/[^"'\s]+\.js)["']/g)) {
        paths.add(new URL(dependency, origin + asset).pathname);
      }
    }
  }

  const redirect = await request('/pad/foo?x=1');
  assert.deepEqual([redirect.status, redirect.headers.Location], [302, '/pad?x=1']);
  assert.equal((await request('/index.html')).status, 404);
  assert.equal((await request('/assets/../pad.html')).status, 404);
});
