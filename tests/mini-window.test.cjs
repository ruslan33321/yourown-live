const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const ts = require('typescript');

const {
  BossVisibilityCoordinator,
  MINI_WINDOW_DEFAULT_HEIGHT,
  MINI_WINDOW_DEFAULT_WIDTH,
  MINI_WINDOW_MARGIN,
  MINI_WINDOW_MIN_HEIGHT,
  MINI_WINDOW_MIN_WIDTH,
  NORMAL_WINDOW_MIN_HEIGHT,
  NORMAL_WINDOW_MIN_WIDTH,
  computeDefaultMiniBounds,
  resolveActiveSlotAfterOverlayExit,
  resolveMiniAudioState,
  resolveMiniControlDensity,
  resolveMiniDanmakuArea,
  resolveMiniPaneState,
  resolveMiniTargetSlot,
  sanitizeMiniBounds,
  sanitizeNormalBounds,
  shouldCaptureMiniWindowBounds,
  shouldCaptureNormalWindowBounds,
} = require('../dist-electron/shared/mini-window.js');
const { MiniWindowController } = require('../dist-electron/main/mini-window-controller.js');
const { StatePersistence } = require('../dist-electron/main/state-persistence.js');

const repoRoot = path.resolve(__dirname, '..');

function loadTsxModule(relativePath, replacements = {}, globals = {}) {
  const file = path.join(repoRoot, 'src', relativePath);
  const localRequire = createRequire(file);
  const mod = { exports: {} };
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  const scopedRequire = (id) => {
    if (Object.hasOwn(replacements, id)) return replacements[id];
    if (id.startsWith('../shared/') || id.startsWith('../../shared/')) {
      return require(path.join(repoRoot, 'dist-electron', 'shared', path.basename(id) + '.js'));
    }
    return localRequire(id);
  };
  new Function('require', 'module', 'exports', ...Object.keys(globals), outputText)(
    scopedRequire,
    mod,
    mod.exports,
    ...Object.values(globals)
  );
  return mod.exports;
}

function collectElements(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  if (node.props && node.props.children !== undefined) {
    collectElements(node.props.children, pred, out);
  }
  return out;
}

function makeSettings(overrides = {}) {
  return {
    layout: '2x2',
    stageDockCount: 3,
    stageMainSlotIndex: 0,
    globalMuted: false,
    soloSlotIndex: null,
    panes: [0, 1, 2, 3].map((slotIndex) => ({
      slotIndex,
      channelId: `ch-${slotIndex}`,
      url: `https://live.example.com/${slotIndex}`,
      platform: 'huya',
      title: `主播 ${slotIndex + 1}`,
      muted: slotIndex !== 0,
      mode: 'pure',
      volume: 0.8,
    })),
    ...overrides,
  };
}

function createFakeAdapter(overrides = {}) {
  const calls = [];
  let bounds = overrides.initialBounds
    ? { ...overrides.initialBounds }
    : { x: 120, y: 80, width: 1480, height: 920 };
  let normalBounds = overrides.initialBounds
    ? { ...overrides.initialBounds }
    : { x: 120, y: 80, width: 1480, height: 920 };
  let maximized = Boolean(overrides.maximized);
  let minimized = Boolean(overrides.minimized);
  let fullScreen = Boolean(overrides.fullScreen);
  let playerFullScreen = Boolean(overrides.playerFullScreen);
  let fullScreenable = overrides.fullScreenable ?? true;
  let alwaysOnTop = Boolean(overrides.alwaysOnTop);
  let alwaysOnTopLevel = 'screen-saver';
  let maximizable = true;
  let minimizable = true;
  let savedMiniBounds = overrides.savedMiniBounds;
  let allWorkAreas = overrides.allWorkAreas ?? [
    { x: 0, y: 0, width: 1920, height: 1040 },
  ];
  let currentWorkArea = overrides.currentWorkArea ?? allWorkAreas[0];
  let leaveFsResolvers = [];
  let unmaxResolvers = [];
  const emittedStates = [];

  const adapter = {
    isMac: Boolean(overrides.isMac),
    isAvailable: () => true,
    isFullScreen: () => fullScreen,
    isPlayerFullScreen: () => playerFullScreen,
    exitPlayerFullScreen: () => {
      calls.push('exitPlayerFullScreen');
      if (overrides.failLeaveFullScreen) return;
      fullScreen = false;
      playerFullScreen = false;
      const list = leaveFsResolvers;
      leaveFsResolvers = [];
      list.forEach((fn) => fn(true));
    },
    waitForLeaveFullScreen: (timeoutMs) => {
      calls.push(`waitForLeaveFullScreen:${timeoutMs}`);
      if (!fullScreen) return Promise.resolve(true);
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(!fullScreen), timeoutMs);
        leaveFsResolvers.push((val) => {
          clearTimeout(timer);
          resolve(val);
        });
      });
    },
    isFullScreenable: () => fullScreenable,
    setFullScreenable: (flag) => {
      calls.push(`setFullScreenable:${flag}`);
      fullScreenable = flag;
    },
    isMaximized: () => maximized,
    isMinimized: () => minimized,
    isVisible: () => true,
    unmaximize: () => {
      calls.push('unmaximize');
      if (overrides.failUnmaximize) return;
      maximized = false;
      bounds = { ...normalBounds };
      const list = unmaxResolvers;
      unmaxResolvers = [];
      list.forEach((fn) => fn(true));
    },
    waitForUnmaximize: (timeoutMs) => {
      calls.push(`waitForUnmaximize:${timeoutMs}`);
      if (!maximized) return Promise.resolve(true);
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(!maximized), timeoutMs);
        unmaxResolvers.push((ok) => {
          clearTimeout(timer);
          resolve(ok);
        });
      });
    },
    maximize: () => {
      calls.push('maximize');
      maximized = true;
    },
    getBounds: () => ({ ...bounds }),
    getNormalBounds: () => ({ ...normalBounds }),
    setBounds: (next) => {
      calls.push(`setBounds:${next.x},${next.y},${next.width}x${next.height}`);
      bounds = { ...next };
      if (!maximized) {
        normalBounds = { ...next };
      }
    },
    setMinimumSize: (w, h) => {
      calls.push(`setMinimumSize:${w}x${h}`);
    },
    isAlwaysOnTop: () => alwaysOnTop,
    setAlwaysOnTop: (flag, level) => {
      calls.push(`setAlwaysOnTop:${flag}:${level}`);
      alwaysOnTop = flag;
      alwaysOnTopLevel = level;
    },
    isMaximizable: () => maximizable,
    setMaximizable: (flag) => {
      calls.push(`setMaximizable:${flag}`);
      maximizable = flag;
    },
    isMinimizable: () => minimizable,
    setMinimizable: (flag) => {
      calls.push(`setMinimizable:${flag}`);
      minimizable = flag;
    },
    setWindowButtonVisibility: (visible) => {
      calls.push(`setWindowButtonVisibility:${visible}`);
    },
    setAspectRatio: (ratio) => {
      calls.push(`setAspectRatio:${ratio}`);
    },
    applyWindowChrome: (mode) => {
      calls.push(`applyWindowChrome:${mode}`);
    },
    getCurrentDisplayWorkArea: () => currentWorkArea,
    getAllDisplayWorkAreas: () => allWorkAreas,
    getSavedMiniBounds: () => savedMiniBounds,
    saveMiniBounds: (b) => {
      savedMiniBounds = { ...b };
      calls.push(`saveMiniBounds:${b.x},${b.y},${b.width}x${b.height}`);
    },
    onStateChanged: (st) => {
      emittedStates.push(st);
    },
  };

  return {
    adapter,
    calls,
    emittedStates,
    getBounds: () => bounds,
    getNormalBounds: () => normalBounds,
    getSavedMiniBounds: () => savedMiniBounds,
    getAlwaysOnTopLevel: () => alwaysOnTopLevel,
    setDisplays: (areas, current) => {
      allWorkAreas = areas;
      currentWorkArea = current ?? areas[0];
    },
    setSimulatedBounds: (next) => {
      bounds = { ...next };
    },
    setMinimized: (flag) => {
      minimized = flag;
    },
    setMaximized: (flag) => {
      maximized = flag;
    },
    setFullScreen: (flag) => {
      fullScreen = flag;
    },
    triggerUnmaximizeResolve: (ok = true) => {
      if (ok) {
        maximized = false;
        bounds = { ...normalBounds };
      }
      const list = unmaxResolvers;
      unmaxResolvers = [];
      list.forEach((fn) => fn(ok));
    },
  };
}

test('resolveMiniTargetSlot 遵循显式点击严格校验与全局优先级选择', () => {
  const settings = makeSettings({
    layout: 'stage',
    stageDockCount: 2,
    stageMainSlotIndex: 2,
  });

  // Explicit slot validation
  assert.deepEqual(resolveMiniTargetSlot(settings, { requestedSlotIndex: 1 }), { slotIndex: 1 });
  assert.deepEqual(resolveMiniTargetSlot(settings, { requestedSlotIndex: 3 }), {
    slotIndex: null,
    reason: 'empty',
  });
  assert.deepEqual(
    resolveMiniTargetSlot(settings, { requestedSlotIndex: 1, castSuspendedSlotIndex: 1 }),
    { slotIndex: null, reason: 'cast-suspended' }
  );

  // Global priority: fullscreen > maximized > stageMain > active > first playable
  assert.deepEqual(
    resolveMiniTargetSlot(settings, {
      fullscreenSlotIndex: 1,
      maximizedSlotIndex: 0,
      activeSlotIndex: 0,
    }),
    { slotIndex: 1 }
  );
  assert.deepEqual(
    resolveMiniTargetSlot(settings, {
      maximizedSlotIndex: 0,
      activeSlotIndex: 1,
    }),
    { slotIndex: 0 }
  );
  assert.deepEqual(resolveMiniTargetSlot(settings, { activeSlotIndex: 1 }), { slotIndex: 2 });

  // Skips cast-suspended stageMain and falls back to active playable pane
  assert.deepEqual(
    resolveMiniTargetSlot(settings, { activeSlotIndex: 1, castSuspendedSlotIndex: 2 }),
    { slotIndex: 1 }
  );

  // All open panes cast-suspended -> reports cast-suspended
  const oneOpen = makeSettings({
    layout: '1x1',
  });
  assert.deepEqual(resolveMiniTargetSlot(oneOpen, { castSuspendedSlotIndex: 0 }), {
    slotIndex: null,
    reason: 'cast-suspended',
  });

  // All empty -> reports empty
  const allEmpty = makeSettings({
    panes: [0, 1, 2, 3].map((slotIndex) => ({
      slotIndex,
      channelId: null,
      url: null,
      platform: null,
      title: `画面 ${slotIndex + 1}`,
      muted: true,
      mode: 'pure',
    })),
  });
  assert.deepEqual(resolveMiniTargetSlot(allEmpty), { slotIndex: null, reason: 'empty' });
});

test('computeDefaultMiniBounds 与 sanitizeMiniBounds 正确处理多屏负坐标与副屏拔除回退', () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1040 };
  const leftSecondary = { x: -1920, y: 0, width: 1920, height: 1080 };

  assert.deepEqual(computeDefaultMiniBounds(primary), {
    x: 1920 - MINI_WINDOW_DEFAULT_WIDTH - MINI_WINDOW_MARGIN,
    y: 1040 - MINI_WINDOW_DEFAULT_HEIGHT - MINI_WINDOW_MARGIN,
    width: MINI_WINDOW_DEFAULT_WIDTH,
    height: MINI_WINDOW_DEFAULT_HEIGHT,
  });

  // Preserves valid saved bounds on negative-coordinate left monitor
  assert.deepEqual(
    sanitizeMiniBounds(
      { x: -600, y: 500, width: 420, height: 240 },
      [primary, leftSecondary],
      primary
    ),
    { x: -600, y: 500, width: 420, height: 240 }
  );

  // Secondary monitor unplugged -> smoothly moves back into primary monitor while preserving size
  assert.deepEqual(
    sanitizeMiniBounds({ x: -600, y: 500, width: 420, height: 240 }, [primary], primary),
    {
      x: 1920 - 420 - MINI_WINDOW_MARGIN,
      y: 1040 - 240 - MINI_WINDOW_MARGIN,
      width: 420,
      height: 240,
    }
  );

  // Clamps too-small size up to minimum & clamps offscreen edge inside display
  assert.deepEqual(
    sanitizeMiniBounds({ x: 1800, y: 950, width: 120, height: 90 }, [primary], primary),
    {
      x: 1920 - MINI_WINDOW_MIN_WIDTH,
      y: 1040 - MINI_WINDOW_MIN_HEIGHT,
      width: MINI_WINDOW_MIN_WIDTH,
      height: MINI_WINDOW_MIN_HEIGHT,
    }
  );

  // Invalid / NaN values fall back to default bounds
  assert.deepEqual(
    sanitizeMiniBounds({ x: NaN, y: Infinity, width: -10, height: NaN }, [primary], primary),
    computeDefaultMiniBounds(primary)
  );
});

test('窗口尺寸捕获规则在过渡态、小窗态、全屏态、最小化态之间严格隔离', () => {
  assert.equal(shouldCaptureNormalWindowBounds('normal', { isFullScreen: false, isMinimized: false }), true);
  assert.equal(shouldCaptureNormalWindowBounds('entering', { isFullScreen: false, isMinimized: false }), false);
  assert.equal(shouldCaptureNormalWindowBounds('mini', { isFullScreen: false, isMinimized: false }), false);
  assert.equal(shouldCaptureNormalWindowBounds('leaving', { isFullScreen: false, isMinimized: false }), false);
  assert.equal(shouldCaptureNormalWindowBounds('normal', { isFullScreen: true, isMinimized: false }), false);
  assert.equal(shouldCaptureNormalWindowBounds('normal', { isFullScreen: false, isMinimized: true }), false);

  assert.equal(shouldCaptureMiniWindowBounds('mini', { isFullScreen: false, isMinimized: false, isMaximized: false }), true);
  assert.equal(shouldCaptureMiniWindowBounds('mini', { isFullScreen: false, isMinimized: false, isMaximized: true }), false);
  assert.equal(shouldCaptureMiniWindowBounds('normal', { isFullScreen: false, isMinimized: false }), false);
  assert.equal(shouldCaptureMiniWindowBounds('entering', { isFullScreen: false, isMinimized: false }), false);
  assert.equal(shouldCaptureMiniWindowBounds('leaving', { isFullScreen: false, isMinimized: false }), false);
  assert.equal(shouldCaptureMiniWindowBounds('mini', { isFullScreen: false, isMinimized: true }), false);
});

test('resolveMiniPaneState 与 resolveMiniAudioState 保持其他分屏静音挂起且不破坏独听与全局静音', () => {
  // Stage dock pane promoted to mini target must exit compactDock and remain visible
  const dockTarget = resolveMiniPaneState(2, 2, {
    isMaximized: false,
    isHiddenByMaximize: false,
    isPlayerFullscreen: false,
    isHiddenByFullscreen: false,
    bossHidden: false,
    stageRole: 'dock',
  });
  assert.deepEqual(dockTarget, {
    isMiniTarget: true,
    isHiddenByMini: false,
    isObscured: false,
    compactDock: false,
  });

  // Non-target pane becomes hidden & obscured immediately
  const siblingPane = resolveMiniPaneState(0, 2, {
    isMaximized: false,
    isHiddenByMaximize: false,
    isPlayerFullscreen: false,
    isHiddenByFullscreen: false,
    bossHidden: false,
    stageRole: 'main',
  });
  assert.deepEqual(siblingPane, {
    isMiniTarget: false,
    isHiddenByMini: true,
    isObscured: true,
    compactDock: false,
  });

  // Audio overlay isolates mini target from persisted soloSlotIndex=0
  const settings = makeSettings({ soloSlotIndex: 0, globalMuted: false });
  assert.deepEqual(
    resolveMiniAudioState(2, settings, {
      miniSlotIndex: 2,
      miniOverride: { muted: false, volume: 0.45 },
      bossHidden: false,
    }),
    { effectiveMuted: false, effectiveVolume: 0.45 }
  );
  // Original solo slot 0 is force-muted while slot 2 is in mini mode
  assert.deepEqual(
    resolveMiniAudioState(0, settings, {
      miniSlotIndex: 2,
      miniOverride: { muted: false, volume: 0.45 },
      bossHidden: false,
    }),
    { effectiveMuted: true, effectiveVolume: 0.8 }
  );
  // Boss key overrides mini audio with highest priority
  assert.deepEqual(
    resolveMiniAudioState(2, settings, {
      miniSlotIndex: 2,
      miniOverride: { muted: false, volume: 0.45 },
      bossHidden: true,
    }),
    { effectiveMuted: true, effectiveVolume: 0.45 }
  );
  // Exiting mini mode immediately restores original soloSlotIndex=0 behavior
  assert.deepEqual(
    resolveMiniAudioState(0, settings, { miniSlotIndex: null, miniOverride: null, bossHidden: false }),
    { effectiveMuted: false, effectiveVolume: 0.8 }
  );
  assert.deepEqual(
    resolveMiniAudioState(2, settings, { miniSlotIndex: null, miniOverride: null, bossHidden: false }),
    { effectiveMuted: true, effectiveVolume: 0.8 }
  );
});

test('小窗控件响应式密度边界与弹幕区域限制符合规范', () => {
  assert.equal(resolveMiniControlDensity(320), 'compact');
  assert.equal(resolveMiniControlDensity(399), 'compact');
  assert.equal(resolveMiniControlDensity(400), 'medium');
  assert.equal(resolveMiniControlDensity(559), 'medium');
  assert.equal(resolveMiniControlDensity(560), 'wide');

  assert.equal(resolveMiniDanmakuArea('full', true), 'third');
  assert.equal(resolveMiniDanmakuArea('half', true), 'third');
  assert.equal(resolveMiniDanmakuArea('full', false), 'full');
});

test('MiniWindowController (Windows)：最大化进入小窗并在退出时先恢复正常 bounds 再重新最大化', async () => {
  const fake = createFakeAdapter({ isMac: false, maximized: true, alwaysOnTop: false });
  const ctrl = new MiniWindowController(fake.adapter);

  const entered = await ctrl.setMiniMode(true, 1);
  assert.equal(entered.active, true);
  assert.equal(entered.phase, 'mini');
  assert.equal(entered.slotIndex, 1);
  assert.equal(entered.alwaysOnTop, true);
  assert.equal(fake.getAlwaysOnTopLevel(), 'floating');
  assert.ok(fake.calls.includes('unmaximize'));
  assert.ok(fake.calls.includes(`setMinimumSize:${MINI_WINDOW_MIN_WIDTH}x${MINI_WINDOW_MIN_HEIGHT}`));
  assert.ok(fake.calls.includes('setMaximizable:false'));
  assert.ok(fake.calls.includes('applyWindowChrome:mini'));

  // Switch slot while in mini mode: updates slotIndex without resizing window
  const callsBeforeSwitch = fake.calls.length;
  const switched = await ctrl.setMiniMode(true, 3);
  assert.equal(switched.slotIndex, 3);
  assert.equal(fake.calls.length, callsBeforeSwitch);

  // User drags mini window to a custom spot
  fake.setSimulatedBounds({ x: 1000, y: 600, width: 500, height: 280 });
  ctrl.captureCurrentMiniBounds();
  assert.deepEqual(fake.getSavedMiniBounds(), { x: 1000, y: 600, width: 500, height: 280 });

  // Exit mini mode: must restore normal bounds BEFORE calling maximize()
  fake.calls.length = 0;
  const exited = await ctrl.setMiniMode(false);
  assert.equal(exited.active, false);
  assert.equal(exited.phase, 'normal');
  assert.equal(exited.slotIndex, null);

  const restoreBoundsIdx = fake.calls.indexOf('setBounds:120,80,1480x920');
  const maximizeIdx = fake.calls.indexOf('maximize');
  assert.ok(restoreBoundsIdx !== -1, 'should restore original normal bounds');
  assert.ok(maximizeIdx !== -1, 'should re-maximize window');
  assert.ok(restoreBoundsIdx < maximizeIdx, 'setBounds must execute before maximize');
  assert.ok(fake.calls.includes(`setMinimumSize:${NORMAL_WINDOW_MIN_WIDTH}x${NORMAL_WINDOW_MIN_HEIGHT}`));
  assert.ok(fake.calls.includes('setMaximizable:true'));
  assert.ok(fake.calls.includes('applyWindowChrome:normal'));
  assert.ok(fake.calls.includes('setAlwaysOnTop:false:screen-saver'));
});

test('MiniWindowController (macOS)：全屏协调、红绿灯隐藏恢复与系统全屏拦截', async () => {
  // Player fullscreen -> mini: registers wait BEFORE exiting fullscreen, hides traffic lights
  const playerFsFake = createFakeAdapter({
    isMac: true,
    fullScreen: true,
    playerFullScreen: true,
  });
  const ctrl1 = new MiniWindowController(playerFsFake.adapter);
  const entered = await ctrl1.setMiniMode(true, 0);
  assert.equal(entered.active, true);
  const waitIdx = playerFsFake.calls.findIndex((c) => c.startsWith('waitForLeaveFullScreen:'));
  const exitIdx = playerFsFake.calls.indexOf('exitPlayerFullScreen');
  assert.ok(waitIdx !== -1 && exitIdx !== -1 && waitIdx < exitIdx);
  assert.ok(playerFsFake.calls.includes('setWindowButtonVisibility:false'));

  await ctrl1.setMiniMode(false);
  assert.ok(playerFsFake.calls.includes('setWindowButtonVisibility:true'));

  // OS fullscreen (not player fullscreen) -> rejected cleanly with user-facing message
  const osFsFake = createFakeAdapter({
    isMac: true,
    fullScreen: true,
    playerFullScreen: false,
  });
  const ctrl2 = new MiniWindowController(osFsFake.adapter);
  const blocked = await ctrl2.setMiniMode(true, 0);
  assert.equal(blocked.active, false);
  assert.equal(blocked.phase, 'normal');
  assert.ok(blocked.error && blocked.error.includes('全屏'));
});

test('MiniWindowController：连续 20 次快速切换与拔除副屏回拉保持稳定', async () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1040 };
  const secondary = { x: 1920, y: 0, width: 1920, height: 1040 };
  const fake = createFakeAdapter({
    allWorkAreas: [primary, secondary],
    currentWorkArea: primary,
    savedMiniBounds: { x: 2400, y: 400, width: 480, height: 270 },
  });
  const ctrl = new MiniWindowController(fake.adapter);

  const pending = [];
  for (let i = 0; i < 20; i += 1) {
    pending.push(ctrl.setMiniMode(i % 2 === 0, i % 4));
  }
  await Promise.all(pending);
  // Last intent (i=19) was enabled=false -> settles cleanly in normal mode
  assert.equal(ctrl.getState().active, false);
  assert.equal(ctrl.getState().phase, 'normal');

  // Re-enter on secondary monitor, then unplug secondary monitor
  await ctrl.setMiniMode(true, 2);
  assert.deepEqual(fake.getBounds(), { x: 2400, y: 400, width: 480, height: 270 });
  fake.setDisplays([primary], primary);
  ctrl.ensureMiniBoundsVisible();
  assert.ok(fake.getBounds().x >= 0 && fake.getBounds().x + fake.getBounds().width <= 1920);

  // Renderer reload resets back to normal window cleanly
  await ctrl.handleRendererReset();
  assert.equal(ctrl.getState().phase, 'normal');
});

test('StatePersistence 独立持久化 miniWindowBounds 且不污染正常 windowBounds', async () => {
  const writes = [];
  const state = { channels: [], settings: makeSettings(), revision: 1 };
  let normalBounds = { x: 100, y: 50, width: 1480, height: 920, isMaximized: false };
  let miniBounds = { x: 1420, y: 750, width: 480, height: 270 };

  const persistence = new StatePersistence({
    getFilePath: () => '/tmp/livehub-state.json',
    getLatestState: () => state,
    getWindowBounds: () => normalBounds,
    getMiniWindowBounds: () => miniBounds,
    files: {
      mkdir: async () => undefined,
      writeFile: async (_p, content) => {
        writes.push(JSON.parse(content));
      },
      rename: async () => undefined,
    },
  });

  assert.equal(await persistence.saveLatest(), true);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].settings.windowBounds, normalBounds);
  assert.deepEqual(writes[0].settings.miniWindowBounds, miniBounds);

  // Moving mini window only changes miniBounds -> flushForQuit must detect dirty miniBounds and write!
  miniBounds = { x: 1200, y: 620, width: 520, height: 292 };
  assert.equal(await persistence.flushForQuit(1000), 'saved');
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].settings.windowBounds, normalBounds);
  assert.deepEqual(writes[1].settings.miniWindowBounds, miniBounds);
});

test('P1-1 回归：分屏放大后进入小窗并切换目标槽位，不产生 isHiddenByMaximize 与 isMiniTarget 冲突', () => {
  const LivePaneStub = () => null;
  const noop = () => {};
  const stubReact = {
    useEffect: noop,
    useLayoutEffect: noop,
    useMemo: (fn) => fn(),
    useRef: (v) => ({ current: v }),
    useState: (v) => [typeof v === 'function' ? v() : v, noop],
  };
  const { SplitGrid } = loadTsxModule(
    'renderer/components/SplitGrid.tsx',
    {
      react: stubReact,
      './LivePane': { LivePane: LivePaneStub },
      // 浮钮自身有真实几何/拖拽逻辑（见 tests/sidebar-dot.test.cjs），这里只关心分屏状态。
      './SidebarToggleDot': { SidebarToggleDot: () => null },
    }
  );
  const settings = makeSettings({ layout: '1x2' });
  const baseProps = {
    settings,
    stageMainSlotIndex: 0,
    stageDockOrder: [],
    onPromoteStageMain: noop,
    bossHidden: false,
    onToggleSidebar: noop,
    authStatus: { huya: { loggedIn: true } },
    reloadEpochs: { huya: 0, douyu: 0, bilibili: 0, douyin: 0, xiaohongshu: 0 },
    slotReloadTicks: [0, 0, 0, 0],
    channelOptions: [],
    activeSlotIndex: 0,
    maximizedSlotIndex: 0,
    fullscreenSlotIndex: null,
    miniAlwaysOnTop: true,
    miniAudioOverride: { muted: false, volume: 0.7 },
    onEnterMiniMode: noop,
    onExitMiniMode: noop,
    onToggleMiniAlwaysOnTop: noop,
    onSwitchMiniSlot: noop,
    onMiniToggleMute: noop,
    onMiniChangeVolume: noop,
    webviewPreloadPath: '',
    onSelectPane: noop,
    onToggleMaximize: noop,
    onToggleFullscreen: noop,
    onWebviewHtmlFullscreenChange: noop,
    onDetectedCategory: noop,
    onBookmarkFromPane: noop,
    getPaneNavigationGeneration: () => 0,
    onChangeSplitRatios: noop,
    onLoadUrlInPane: noop,
    onLoadChannelInPane: noop,
    onSelectChannelId: noop,
    onToggleMute: noop,
    onToggleSolo: noop,
    onToggleMode: noop,
    onUpdateTitle: noop,
    onUpdatePanePrefs: noop,
    onChangeRoomPlaybackDelay: noop,
    onClearPane: noop,
    onSwapPanes: noop,
    onLoginPlatform: noop,
    onChangeDanmakuArea: noop,
    onChangeDanmakuOpacity: noop,
    onChangeDanmakuFontSize: noop,
    onChangeDanmakuSpeed: noop,
    onChangeDanmakuMode: noop,
    onChangeDanmakuBlockKeywords: noop,
    onChangeDanmakuShowSuperChat: noop,
  };

  // Switch to slot 1 while slot 0 remains maximizedSlotIndex in App state
  const miniTree = SplitGrid({ ...baseProps, miniSlotIndex: 1 });
  const miniPanes = collectElements(miniTree, (el) => el.type === LivePaneStub);
  assert.equal(miniPanes.length, 2);
  assert.equal(miniPanes[0].props.isHiddenByMini, true);
  assert.equal(miniPanes[0].props.isMaximized, false);
  assert.equal(miniPanes[0].props.isHiddenByMaximize, false);
  assert.equal(miniPanes[1].props.isMiniTarget, true);
  assert.equal(miniPanes[1].props.isHiddenByMini, false);
  assert.equal(miniPanes[1].props.isHiddenByMaximize, false);

  // Exit mini mode -> slot 0's original maximized layout is seamlessly restored
  const normalTree = SplitGrid({ ...baseProps, miniSlotIndex: null });
  const normalPanes = collectElements(normalTree, (el) => el.type === LivePaneStub);
  assert.equal(normalPanes[0].props.isMaximized, true);
  assert.equal(normalPanes[1].props.isHiddenByMaximize, true);

  // P1-A: Exiting mini mode into fullscreen on slot 1 while slot 0 is maximized must keep slot 1 visible!
  const fsTree = SplitGrid({ ...baseProps, miniSlotIndex: null, fullscreenSlotIndex: 1 });
  const fsPanes = collectElements(fsTree, (el) => el.type === LivePaneStub);
  assert.equal(fsPanes[0].props.isMaximized, false);
  assert.equal(fsPanes[0].props.isObscured, true);
  assert.equal(fsPanes[1].props.isPlayerFullscreen, true);
  assert.equal(fsPanes[1].props.isHiddenByMaximize, false);
  assert.equal(fsPanes[1].props.isObscured, false);
});

test('P1-2 回归：小窗调音与普通模式 240ms 防抖严格隔离，退出或进入小窗不交叉污染持久化音量', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timers = [];
  const fakeWindow = {
    innerWidth: 480,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  // Stateful mini hook runner for a single DirectPlayer component instance
  let hookIdx = 0;
  const states = [];
  const refs = [];
  const effects = [];
  const hooks = {
    useState: (init) => {
      const i = hookIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], (next) => { states[i] = typeof next === 'function' ? next(states[i]) : next; }];
    },
    useRef: (init) => {
      const i = hookIdx++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useLayoutEffect: () => {},
    useEffect: (fn, deps) => {
      const i = hookIdx++;
      const prev = effects[i];
      const changed = !prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps?.[idx]));
      if (changed) {
        effects[i] = { fn, deps };
        timers.push(fn);
      }
    },
  };

  const { DirectPlayer } = loadTsxModule(
    'renderer/components/DirectPlayer.tsx',
    {
      react: hooks,
      'react-dom': { createPortal: (x) => x },
      'mpegts.js': {},
      'hls.js': {},
      '../player/huya-hevc-loader': {},
      './DanmakuOverlay': { DanmakuOverlay: () => null },
      './DanmakuSettingsPopover': { DanmakuSettingsPopover: () => null },
      './SuperChatPanel': { SuperChatPanel: () => null },
    },
    { window: fakeWindow, document: { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {} } }
  );

  const persistedCalls = [];
  const miniCalls = [];
  const runRender = (props) => {
    hookIdx = 0;
    timers.length = 0;
    const tree = DirectPlayer(props);
    for (const eff of timers) eff();
    return tree;
  };

  // 1) In mini mode: wheel volume change writes immediately to mini callback, never schedules persisted write
  const miniTree = runRender({
    slotIndex: 1,
    platform: 'bilibili',
    roomId: '100',
    muted: false,
    volume: 0.8,
    miniMode: true,
    reloadToken: 0,
    onToggleMute: () => {},
    onReload: () => {},
    onChangeVolume: (v) => miniCalls.push(v),
  });
  miniTree.props.onWheel({ deltaY: 100, preventDefault: () => {}, target: null });
  assert.deepEqual(miniCalls, [0.75]);

  // Immediately exit mini mode (<240ms) and advance timers -> persisted callback must NOT be called
  runRender({
    slotIndex: 1,
    platform: 'bilibili',
    roomId: '100',
    muted: false,
    volume: 0.8,
    miniMode: false,
    reloadToken: 0,
    onToggleMute: () => {},
    onReload: () => {},
    onChangeVolume: (v) => persistedCalls.push(v),
  });
  t.mock.timers.tick(500);
  assert.deepEqual(persistedCalls, []);

  // 2) Reverse: adjust volume in normal mode (starts 240ms debounce), then enter mini mode within 100ms
  const normalTree = runRender({
    slotIndex: 1,
    platform: 'bilibili',
    roomId: '100',
    muted: false,
    volume: 0.8,
    miniMode: false,
    reloadToken: 0,
    onToggleMute: () => {},
    onReload: () => {},
    onChangeVolume: (v) => persistedCalls.push(v),
  });
  normalTree.props.onWheel({ deltaY: 100, preventDefault: () => {}, target: null });
  t.mock.timers.tick(100);
  // Enter mini mode before 240ms fires -> pending normal timer is cancelled cleanly
  runRender({
    slotIndex: 1,
    platform: 'bilibili',
    roomId: '100',
    muted: false,
    volume: 0.8,
    miniMode: true,
    reloadToken: 0,
    onToggleMute: () => {},
    onReload: () => {},
    onChangeVolume: (v) => miniCalls.push(v),
  });
  t.mock.timers.tick(500);
  assert.deepEqual(persistedCalls, []);
  assert.deepEqual(miniCalls, [0.75]);
});

test('P1-3 回归：副屏拔除后退出小窗，正常窗口快照重新校准回主屏可见区域', async () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1040 };
  const secondary = { x: 1920, y: 0, width: 1920, height: 1040 };
  const fake = createFakeAdapter({
    initialBounds: { x: 2200, y: 80, width: 1480, height: 920 },
    allWorkAreas: [primary, secondary],
    currentWorkArea: secondary,
  });
  const ctrl = new MiniWindowController(fake.adapter);

  await ctrl.setMiniMode(true, 0);
  // Unplug secondary display while in mini mode
  fake.setDisplays([primary], primary);
  ctrl.ensureMiniBoundsVisible();
  assert.ok(fake.getBounds().x >= 0 && fake.getBounds().x + fake.getBounds().width <= 1920);

  // Exit mini mode -> normal bounds must be sanitized onto primary monitor, NOT x=2200!
  await ctrl.setMiniMode(false);
  const restored = fake.getBounds();
  assert.ok(restored.x >= primary.x && restored.x + restored.width <= primary.x + primary.width);
  assert.ok(restored.y >= primary.y && restored.y + restored.height <= primary.y + primary.height);

  // Pure function check
  const sanitized = sanitizeNormalBounds(
    { x: 2200, y: 80, width: 1480, height: 920, isMaximized: false },
    [primary],
    primary
  );
  assert.equal(sanitized.x, Math.round((1920 - 1480) / 2));
  assert.equal(sanitized.y, Math.round((1040 - 920) / 2));
});

test('P1-4 回归：取消最大化超时回滚至 normal，不污染保存的小窗尺寸', async () => {
  const prevSaved = { x: 1420, y: 750, width: 480, height: 270 };
  const fake = createFakeAdapter({
    maximized: true,
    failUnmaximize: true,
    savedMiniBounds: prevSaved,
  });
  const ctrl = new MiniWindowController(fake.adapter, { unmaximizeTimeoutMs: 20 });

  const result = await ctrl.setMiniMode(true, 0);
  assert.equal(result.active, false);
  assert.equal(result.phase, 'normal');
  assert.ok(result.error && result.error.includes('最大化'));
  assert.deepEqual(fake.getSavedMiniBounds(), prevSaved);
});

test('P2-5 & P2-9 回归：macOS 禁止小窗期全屏、异常全屏同步清理与渲染重置作废待执行进入请求', async () => {
  // P2-5: macOS toggles setFullScreenable(false/true) and handles unexpected OS fullscreen cleanly
  const macFake = createFakeAdapter({ isMac: true, fullScreenable: true });
  const macCtrl = new MiniWindowController(macFake.adapter);
  await macCtrl.setMiniMode(true, 0);
  assert.ok(macFake.calls.includes('setFullScreenable:false'));

  macFake.calls.length = 0;
  macCtrl.handleUnexpectedFullScreenEnter();
  assert.equal(macCtrl.getState().active, false);
  assert.equal(macCtrl.getState().phase, 'normal');
  assert.ok(macFake.calls.includes('setFullScreenable:true'));
  assert.ok(macFake.calls.includes('setWindowButtonVisibility:true'));
  assert.equal(macFake.calls.some((c) => c.startsWith('setBounds:')), false);

  // P2-9: Interleaved enter + renderer reset settles cleanly in normal state
  const raceFake = createFakeAdapter({ isMac: false });
  const raceCtrl = new MiniWindowController(raceFake.adapter);
  await Promise.all([
    raceCtrl.setMiniMode(true, 0),
    raceCtrl.handleRendererReset(),
  ]);
  assert.equal(raceCtrl.getState().active, false);
  assert.equal(raceCtrl.getState().phase, 'normal');
});

test('P2-8 & P2-10 回归：小窗 SC 胶囊禁用打开抽屉、网页小窗紧凑宽度仍保留置顶按钮', () => {
  const noop = () => {};
  const stubReact = {
    memo: (c) => c,
    useCallback: (fn) => fn,
    useEffect: noop,
    useMemo: (fn) => fn(),
    useReducer: () => [{
      sc: { items: [{ id: 'sc-1', platform: 'bilibili', roomKey: 'bilibili:1', user: 'u', text: 'hi', price: 30, priceLabel: '¥30', ts: Date.now(), expiresAt: Date.now() + 60_000 }], clearSeq: 0 },
      drawerOpen: true,
      unreadCount: 1,
      toastItem: null,
      highlightedId: null,
      resyncSeq: 0,
    }, noop],
    useRef: (v) => ({ current: v }),
    useState: (v) => [typeof v === 'function' ? v() : v, noop],
  };
  const { SuperChatPanel } = loadTsxModule(
    'renderer/components/SuperChatPanel.tsx',
    {
      react: stubReact,
      '../player/useSuperChatPosition': {
        useSuperChatPosition: () => ({
          layout: { left: 0, top: 0, width: 100, height: 28, pillSpace: 100, toastWidth: 200, toastLeft: 0, panelLeft: 0, panelTop: 0, panelWidth: 200, panelHeight: 200, inlineToast: false, opensUp: false, pillsOnLeft: false },
          locked: false,
          toggleLock: noop,
          handlers: {},
          suppressClick: () => false,
        }),
      },
    },
    { window: {}, document: { addEventListener: noop, removeEventListener: noop } }
  );

  const scTree = SuperChatPanel({
    miniMode: true,
    playerRef: { current: null },
    slotIndex: 0,
    platform: 'bilibili',
    streamKey: 'bilibili:1',
    enabled: true,
    showSuperChat: true,
  });
  // No drawer rendered, and mini pill is disabled with no click handler
  assert.equal(collectElements(scTree, (el) => el.props?.className === 'sc-history-drawer').length, 0);
  const pills = collectElements(scTree, (el) => el.props?.className === 'sc-mini-pill');
  assert.equal(pills.length, 1);
  assert.equal(pills[0].props.disabled, true);
  assert.equal(pills[0].props.onClick, undefined);

  // P2-10: MiniWindowControls keeps Pin button visible on web variant even at 320px
  const { MiniWindowControls } = loadTsxModule(
    'renderer/components/MiniWindowControls.tsx',
    { react: stubReact },
    { window: { innerWidth: 320, livehub: { platform: 'win32' }, addEventListener: noop, removeEventListener: noop }, navigator: {} }
  );
  const webBar = MiniWindowControls({
    variant: 'web',
    width: 320,
    title: 'B站',
    platform: 'web',
    alwaysOnTop: true,
    currentSlotIndex: 0,
    onExitMiniMode: noop,
    onToggleAlwaysOnTop: noop,
  });
  const pinButtons = collectElements(webBar, (el) => el.type === 'button' && el.props?.['aria-label']?.includes('置顶'));
  assert.equal(pinButtons.length, 1);
});

test('P1-B & P2-B & P2-C 回归：等待 unmaximize 时异常全屏/重置彻底取消进入，退出全屏恢复原快照，且校准不污染尺寸', async () => {
  // 1) Unexpected fullscreen during in-flight unmaximize must cancel enter (never setBounds 480x270)
  //    AND restore original maximized normal bounds when leaving fullscreen!
  const fake1 = createFakeAdapter({
    isMac: true,
    maximized: true,
    failUnmaximize: true,
    initialBounds: { x: 140, y: 90, width: 1400, height: 860 },
  });
  const ctrl1 = new MiniWindowController(fake1.adapter, { unmaximizeTimeoutMs: 500 });
  const enterPromise = ctrl1.setMiniMode(true, 0);
  // Wait a microtask so enterMiniMode reaches await waitForUnmaximize
  await new Promise((r) => setImmediate(r));
  fake1.setFullScreen(true);
  ctrl1.handleUnexpectedFullScreenEnter();
  fake1.triggerUnmaximizeResolve(true);
  await enterPromise;

  assert.equal(ctrl1.getState().active, false);
  assert.equal(ctrl1.getState().phase, 'normal');
  assert.equal(fake1.calls.some((c) => c.includes('480x270')), false);
  assert.ok(fake1.calls.includes('setFullScreenable:true'));

  // Leave unexpected fullscreen -> preserved normal snapshot (140,90,1400x860 + maximize) is restored!
  fake1.calls.length = 0;
  fake1.setFullScreen(false);
  ctrl1.handleFullScreenLeave();
  const restoreIdx = fake1.calls.indexOf('setBounds:140,90,1400x860');
  const maxIdx = fake1.calls.indexOf('maximize');
  assert.ok(restoreIdx !== -1 && maxIdx !== -1 && restoreIdx < maxIdx);

  // 2) Unexpected fullscreen from stable mini mode preserves normal snapshot and restores on leave-full-screen
  const fake2 = createFakeAdapter({
    isMac: true,
    maximized: false,
    initialBounds: { x: 200, y: 120, width: 1300, height: 800 },
  });
  const ctrl2 = new MiniWindowController(fake2.adapter);
  await ctrl2.setMiniMode(true, 0);
  assert.equal(ctrl2.getState().active, true);

  fake2.calls.length = 0;
  fake2.setFullScreen(true);
  ctrl2.handleUnexpectedFullScreenEnter();
  assert.equal(ctrl2.getState().active, false);
  assert.equal(fake2.calls.some((c) => c.startsWith('setBounds:')), false);

  fake2.setFullScreen(false);
  ctrl2.handleFullScreenLeave();
  assert.ok(fake2.calls.includes('setBounds:200,120,1300x800'));

  // 3) P2-C: Renderer reset while unmaximize is in flight cancels enter cleanly (never shrinks to mini)
  const prevSaved = { x: 1420, y: 750, width: 480, height: 270 };
  const fake3 = createFakeAdapter({
    isMac: false,
    maximized: true,
    failUnmaximize: true,
    savedMiniBounds: prevSaved,
  });
  const ctrl3 = new MiniWindowController(fake3.adapter, { unmaximizeTimeoutMs: 500 });
  const pEnter = ctrl3.setMiniMode(true, 0);
  await new Promise((r) => setImmediate(r));
  const pReset = ctrl3.handleRendererReset();
  fake3.triggerUnmaximizeResolve(true);
  await Promise.all([pEnter, pReset]);
  assert.equal(ctrl3.getState().active, false);
  assert.equal(ctrl3.getState().phase, 'normal');
  assert.equal(fake3.calls.some((c) => c.includes('480x270')), false);
  assert.equal(fake3.calls.includes('setAlwaysOnTop:true:floating'), false);

  // 4) P2-B: ensureMiniBoundsVisible() refuses to save bounds if window is maximized or fullscreen
  const fake4 = createFakeAdapter({
    savedMiniBounds: prevSaved,
  });
  const ctrl4 = new MiniWindowController(fake4.adapter);
  await ctrl4.setMiniMode(true, 0);
  fake4.setSimulatedBounds({ x: 0, y: 0, width: 1920, height: 1040 });
  fake4.setMaximized(true);
  ctrl4.ensureMiniBoundsVisible();
  assert.deepEqual(fake4.getSavedMiniBounds(), prevSaved);
});

test('P1-B 终审回归：取消最大化与提前退出全屏逆序，以及全屏中执行 exitMiniMode 不丢失最大化状态', async () => {
  // 1) Reverse order: enter(maximized) -> await unmaximize -> enter FS -> leave FS -> delayed unmaximize resolves
  const fake1 = createFakeAdapter({
    isMac: false,
    maximized: true,
    failUnmaximize: true,
    initialBounds: { x: 160, y: 70, width: 1440, height: 900 },
  });
  const ctrl1 = new MiniWindowController(fake1.adapter, { unmaximizeTimeoutMs: 500 });
  const enterPromise = ctrl1.setMiniMode(true, 0);
  await new Promise((r) => setImmediate(r));

  fake1.setFullScreen(true);
  ctrl1.handleUnexpectedFullScreenEnter();

  // Fullscreen exits BEFORE delayed unmaximize finishes -> must defer restore until unmaximize settles
  fake1.calls.length = 0;
  fake1.setFullScreen(false);
  ctrl1.handleFullScreenLeave();
  assert.equal(fake1.calls.includes('maximize'), false);

  // Now delayed unmaximize finally finishes -> deferred snapshot restores normalBounds + maximize()!
  fake1.triggerUnmaximizeResolve(true);
  await enterPromise;
  assert.equal(ctrl1.getState().phase, 'normal');
  assert.equal(fake1.adapter.isMaximized(), true);
  const restoreIdx = fake1.calls.indexOf('setBounds:160,70,1440x900');
  const maxIdx = fake1.calls.indexOf('maximize');
  assert.ok(restoreIdx !== -1 && maxIdx !== -1 && restoreIdx < maxIdx);

  // 2) exitMiniMode() called while OS fullscreen is already active -> defers setBounds/maximize to leave-full-screen
  const fake2 = createFakeAdapter({
    isMac: true,
    maximized: true,
    initialBounds: { x: 100, y: 60, width: 1360, height: 840 },
  });
  const ctrl2 = new MiniWindowController(fake2.adapter);
  await ctrl2.setMiniMode(true, 0);
  assert.equal(ctrl2.getState().active, true);

  fake2.calls.length = 0;
  fake2.setFullScreen(true);
  await ctrl2.setMiniMode(false);
  assert.equal(ctrl2.getState().phase, 'normal');
  assert.equal(fake2.calls.some((c) => c.startsWith('setBounds:')), false);
  assert.equal(fake2.calls.includes('maximize'), false);

  fake2.setFullScreen(false);
  ctrl2.handleFullScreenLeave();
  assert.equal(fake2.adapter.isMaximized(), true);
  const r2 = fake2.calls.indexOf('setBounds:100,60,1360x840');
  const m2 = fake2.calls.indexOf('maximize');
  assert.ok(r2 !== -1 && m2 !== -1 && r2 < m2);

  // 3) >400ms late native unmaximize arriving AFTER waitForUnmaximize timeout + early fullscreen exit
  let clock = 1000;
  const fake3 = createFakeAdapter({
    isMac: false,
    maximized: true,
    failUnmaximize: true,
    initialBounds: { x: 180, y: 80, width: 1440, height: 900 },
  });
  const ctrl3 = new MiniWindowController(fake3.adapter, {
    unmaximizeTimeoutMs: 25,
    lateUnmaximizeGraceMs: 1500,
    now: () => clock,
  });
  const enter3 = ctrl3.setMiniMode(true, 0);
  await new Promise((r) => setImmediate(r));
  fake3.setFullScreen(true);
  ctrl3.handleUnexpectedFullScreenEnter();
  fake3.setFullScreen(false);
  ctrl3.handleFullScreenLeave();
  // Wait past unmaximizeTimeoutMs (simulates t=403ms timeout while still maximized)
  await enter3;
  assert.equal(ctrl3.getState().phase, 'normal');
  assert.equal(fake3.adapter.isMaximized(), true);

  // Simulates t=474ms late native OS unmaximize event firing after timeout
  clock += 74;
  fake3.calls.length = 0;
  fake3.setMaximized(false);
  ctrl3.handleNativeUnmaximize();
  assert.equal(fake3.adapter.isMaximized(), true);
  const r3 = fake3.calls.indexOf('setBounds:180,80,1440x900');
  const m3 = fake3.calls.indexOf('maximize');
  assert.ok(r3 !== -1 && m3 !== -1 && r3 < m3);

  // Subsequent normal user unmaximize is NOT interfered with (compensation was consumed once)
  fake3.calls.length = 0;
  fake3.setMaximized(false);
  ctrl3.handleNativeUnmaximize();
  assert.equal(fake3.adapter.isMaximized(), false);
  assert.equal(fake3.calls.includes('maximize'), false);

  // 4) Timeout occurs WHILE STILL in fullscreen -> exits fullscreen -> late native unmaximize arrives AFTER fullscreen exit
  let clock4 = 2000;
  const fake4 = createFakeAdapter({
    isMac: false,
    maximized: true,
    failUnmaximize: true,
    initialBounds: { x: 210, y: 90, width: 1420, height: 880 },
  });
  const ctrl4 = new MiniWindowController(fake4.adapter, {
    unmaximizeTimeoutMs: 25,
    lateUnmaximizeGraceMs: 1500,
    now: () => clock4,
  });
  const enter4 = ctrl4.setMiniMode(true, 0);
  await new Promise((r) => setImmediate(r));
  fake4.setFullScreen(true);
  ctrl4.handleUnexpectedFullScreenEnter();
  // Timeout while still fullscreen
  await enter4;
  clock4 += 406;
  assert.equal(ctrl4.getState().phase, 'normal');

  // Exit fullscreen -> restores bounds + maximize
  clock4 += 42;
  fake4.calls.length = 0;
  fake4.setFullScreen(false);
  ctrl4.handleFullScreenLeave();
  assert.equal(fake4.adapter.isMaximized(), true);
  assert.ok(fake4.calls.includes('setBounds:210,90,1420x880'));

  // Late native unmaximize arrives AFTER fullscreen exit -> must re-restore bounds + maximize!
  clock4 += 41;
  fake4.calls.length = 0;
  fake4.setMaximized(false);
  ctrl4.handleNativeUnmaximize();
  assert.equal(fake4.adapter.isMaximized(), true);
  const r4 = fake4.calls.indexOf('setBounds:210,90,1420x880');
  const m4 = fake4.calls.indexOf('maximize');
  assert.ok(r4 !== -1 && m4 !== -1 && r4 < m4);

  // 5) Timeout while still fullscreen -> late unmaximize arrives DURING fullscreen (consumes compensation) ->
  //    exit fullscreen restores maximized -> subsequent normal user unmaximize is NOT swallowed!
  let clock5 = 3000;
  const fake5 = createFakeAdapter({
    isMac: false,
    maximized: true,
    failUnmaximize: true,
    initialBounds: { x: 150, y: 75, width: 1380, height: 850 },
  });
  const ctrl5 = new MiniWindowController(fake5.adapter, {
    unmaximizeTimeoutMs: 25,
    lateUnmaximizeGraceMs: 1500,
    now: () => clock5,
  });
  const enter5 = ctrl5.setMiniMode(true, 0);
  await new Promise((r) => setImmediate(r));
  fake5.setFullScreen(true);
  ctrl5.handleUnexpectedFullScreenEnter();
  await enter5;
  clock5 += 406;

  // Late unmaximize arrives while still fullscreen -> consumes compensation cleanly without calling setBounds
  clock5 += 15;
  fake5.calls.length = 0;
  fake5.setMaximized(false);
  ctrl5.handleNativeUnmaximize();
  assert.equal(fake5.calls.includes('maximize'), false);

  // Fullscreen exits -> restores maximized
  clock5 += 20;
  fake5.setFullScreen(false);
  ctrl5.handleFullScreenLeave();
  assert.equal(fake5.adapter.isMaximized(), true);

  // User manually unmaximizes afterwards -> must NOT be re-maximized!
  clock5 += 100;
  fake5.calls.length = 0;
  fake5.setMaximized(false);
  ctrl5.handleNativeUnmaximize();
  assert.equal(fake5.adapter.isMaximized(), false);
  assert.equal(fake5.calls.includes('maximize'), false);

  // 6) isFullScreen() becomes true BEFORE enter-full-screen event fires -> timeout arms compensation ->
  //    delayed handleUnexpectedFullScreenEnter() arrives (must NOT wipe compensation) -> exit fullscreen ->
  //    late native unmaximize still restores bounds + maximize!
  let clock6 = 4000;
  const fake6 = createFakeAdapter({
    isMac: false,
    maximized: true,
    failUnmaximize: true,
    initialBounds: { x: 190, y: 85, width: 1410, height: 870 },
  });
  const ctrl6 = new MiniWindowController(fake6.adapter, {
    unmaximizeTimeoutMs: 25,
    lateUnmaximizeGraceMs: 1500,
    now: () => clock6,
  });
  const enter6 = ctrl6.setMiniMode(true, 0);
  await new Promise((r) => setImmediate(r));
  // Fullscreen state is already true, but enter-full-screen event has NOT fired yet
  fake6.setFullScreen(true);
  await enter6;
  clock6 += 406;
  assert.equal(ctrl6.getState().phase, 'normal');

  // Delayed enter-full-screen event arrives now
  clock6 += 10;
  ctrl6.handleUnexpectedFullScreenEnter();

  // Exit fullscreen -> restores bounds + maximize
  clock6 += 30;
  fake6.setFullScreen(false);
  ctrl6.handleFullScreenLeave();
  assert.equal(fake6.adapter.isMaximized(), true);

  // Late native unmaximize arrives -> compensation must still be intact and restore maximized!
  clock6 += 40;
  fake6.calls.length = 0;
  fake6.setMaximized(false);
  ctrl6.handleNativeUnmaximize();
  assert.equal(fake6.adapter.isMaximized(), true);
  const r6 = fake6.calls.indexOf('setBounds:190,85,1410x870');
  const m6 = fake6.calls.indexOf('maximize');
  assert.ok(r6 !== -1 && m6 !== -1 && r6 < m6);
});

test('P1-C & P2-A & P2-D 终审回归：老板键初始化快照不覆盖新事件、退出全屏立即归位放大槽位、webview 排除 IME', () => {
  // P1-C: Slow initial snapshot (bossHidden=false) cannot overwrite newer live boss-key hide (bossHidden=true)
  const coord1 = new BossVisibilityCoordinator();
  const token1 = coord1.captureSnapshotToken();
  assert.equal(coord1.applyLiveEvent(true), true);
  assert.equal(coord1.applyInitialSnapshot(token1, false), false);
  assert.equal(coord1.getBossHidden(), true);
  assert.equal(
    resolveMiniAudioState(0, makeSettings(), {
      miniSlotIndex: null,
      miniOverride: null,
      bossHidden: coord1.getBossHidden(),
    }).effectiveMuted,
    true
  );

  // When no live event arrived during boot, initial snapshot (bossHidden=true on reload) takes effect
  const coord2 = new BossVisibilityCoordinator();
  const token2 = coord2.captureSnapshotToken();
  assert.equal(coord2.applyInitialSnapshot(token2, true), true);
  assert.equal(coord2.getBossHidden(), true);

  // P2-A: Overlay exit restores visible maximized slot immediately
  assert.equal(resolveActiveSlotAfterOverlayExit(1, 0, 2), 0);
  assert.equal(resolveActiveSlotAfterOverlayExit(1, null, 2), 1);
  assert.equal(resolveActiveSlotAfterOverlayExit(1, 3, 2), 1);

  // P2-D: webview Escape excludes IME composing state
  const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main/main.ts'), 'utf8');
  assert.match(mainSrc, /before-input-event[\s\S]*?!input\.isComposing[\s\S]*?input\.key === 'Escape'/);
});


