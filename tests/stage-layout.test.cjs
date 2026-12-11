const assert = require('node:assert/strict');
const { test } = require('node:test');
const { isValidLayoutMode, LAYOUT_CONFIGS } = require('../dist-electron/shared/platforms.js');
const {
  DEFAULT_STAGE_DOCK_SLOTS,
  DEFAULT_STAGE_ROW_RATIO,
  MAX_PANE_SLOTS,
  MAX_STAGE_DOCK_SLOTS,
  MAX_STAGE_ROW_RATIO,
  MIN_STAGE_DOCK_SLOTS,
  MIN_STAGE_ROW_RATIO,
  clampStageDockCount,
  clampStageRowRatio,
  getVisibleSlotCount,
  promoteStageMainInSettings,
  resizeStageDockInSettings,
  resolveStageMainSlotIndex,
  syncStageDockOrder,
} = require('../dist-electron/shared/stage-layout.js');

function createSettings(overrides = {}) {
  return {
    layout: 'stage',
    stageDockCount: 3,
    stageMainSlotIndex: 0,
    globalMuted: false,
    soloSlotIndex: null,
    panes: Array.from({ length: MAX_PANE_SLOTS }, (_, slotIndex) => ({
      slotIndex,
      channelId: `channel-${slotIndex}`,
      url: `https://example.com/${slotIndex}`,
      title: `画面 ${slotIndex + 1}`,
      muted: slotIndex !== 0,
    })),
    ...overrides,
  };
}

test('只接受已注册的布局，可见槽数始终在四槽范围内', () => {
  const fixedLayouts = { '1x1': 1, '1x2': 2, '2x1': 2, '1+2': 3, '2x2': 4 };
  for (const [layout, count] of Object.entries(fixedLayouts)) {
    assert.equal(isValidLayoutMode(layout), true);
    assert.equal(getVisibleSlotCount({ layout, stageDockCount: 1 }), count);
  }
  assert.equal(isValidLayoutMode('stage'), true);
  assert.deepEqual(LAYOUT_CONFIGS.stage, {
    label: '导播台', count: 4, description: '主副导播台（上主下多小屏 · 点击秒切）',
  });
  for (const layout of ['toString', '__proto__', 'STAGE', '', 4, null, undefined, {}]) {
    assert.equal(isValidLayoutMode(layout), false);
    assert.equal(getVisibleSlotCount({ layout }), 2);
  }
  assert.equal(MAX_PANE_SLOTS, 4);
  assert.equal(getVisibleSlotCount({ layout: 'stage' }), 4);
  assert.equal(getVisibleSlotCount({ layout: 'stage', stageDockCount: 1 }), 2);
  assert.equal(getVisibleSlotCount({ layout: 'stage', stageDockCount: 2 }), 3);
  assert.equal(getVisibleSlotCount({ layout: 'stage', stageDockCount: 6 }), 4);
});

test('副屏数量和主屏行高限制在各自范围内，异常值使用默认配置', () => {
  assert.deepEqual([MIN_STAGE_DOCK_SLOTS, MAX_STAGE_DOCK_SLOTS, DEFAULT_STAGE_DOCK_SLOTS], [1, 3, 3]);
  assert.deepEqual([MIN_STAGE_ROW_RATIO, MAX_STAGE_ROW_RATIO, DEFAULT_STAGE_ROW_RATIO], [45, 85, 74]);
  for (const value of [undefined, null, '2', false, {}, NaN, Infinity, -Infinity]) {
    assert.equal(clampStageDockCount(value), 3);
    assert.equal(clampStageRowRatio(value), 74);
  }
  assert.deepEqual([-4, 1, 2.8, 3, 99].map(clampStageDockCount), [1, 1, 2, 3, 3]);
  assert.deepEqual([0, 45, 64.5, 85, 100].map(clampStageRowRatio), [45, 45, 64.5, 85, 85]);
});

test('主屏槽位必须是可见的整数槽位', () => {
  for (const stageMainSlotIndex of [undefined, null, '1', NaN, Infinity, -1, 1.2, 2, 3]) {
    assert.equal(resolveStageMainSlotIndex({ layout: 'stage', stageDockCount: 1, stageMainSlotIndex }), 0);
  }
  assert.equal(resolveStageMainSlotIndex({ layout: 'stage', stageDockCount: 1, stageMainSlotIndex: 1 }), 1);
  assert.equal(resolveStageMainSlotIndex({ layout: 'stage', stageMainSlotIndex: 3 }), 3);
  assert.equal(resolveStageMainSlotIndex({ layout: '1+2', stageMainSlotIndex: 2 }), 2);
  assert.equal(resolveStageMainSlotIndex({ layout: '1x2', stageMainSlotIndex: 2 }), 0);
});

test('单屏启动时仍按导播台的可见范围恢复保存的主屏槽位', () => {
  const savedSettings = createSettings({ layout: '1x1', stageDockCount: 3, stageMainSlotIndex: 3 });
  const { stageDockCount, stageMainSlotIndex } = savedSettings;
  assert.equal(getVisibleSlotCount(savedSettings), 1);
  assert.equal(resolveStageMainSlotIndex({ layout: 'stage', stageDockCount, stageMainSlotIndex }), 3);
});

test('副屏顺序去重并排除无效槽位，按槽号补齐缺失项', () => {
  const prevOrder = Object.freeze([3, -1, 3, 1, 0, 1.5, NaN, 6]);
  assert.deepEqual(syncStageDockOrder(prevOrder, 4, 0), [3, 1, 2]);
  assert.deepEqual(syncStageDockOrder(prevOrder, 3, 1), [0, 2]);
  assert.deepEqual(syncStageDockOrder([], 4, 2), [0, 1, 3]);
  assert.deepEqual(syncStageDockOrder([3, 1], 4, 2, 0), [3, 1, 0]);
  for (const invalidSwap of [-1, 4, 1.5, 1, NaN]) {
    assert.deepEqual(syncStageDockOrder([3, 1, 2], 4, 1, invalidSwap), [3, 2, 0]);
  }
  assert.deepEqual(syncStageDockOrder([0, 3, 1, 2], 4, 1, 0), [3, 0, 2]);
});

test('切主屏时旧主屏补到目标副屏的原位置，其余副屏原地保留', () => {
  for (const [main, dockOrder] of [[0, [3, 1, 2]], [1, [2, 3, 0]], [2, [1, 0, 3]], [3, [1, 2, 0]]]) {
    const prev = createSettings({ stageMainSlotIndex: main });
    for (const [index, target] of dockOrder.entries()) {
      const result = promoteStageMainInSettings(prev, target);
      assert.equal(result.promoted, true);
      assert.equal(result.prevMain, main);
      assert.equal(result.nextMain, target);
      assert.equal(result.settings.stageMainSlotIndex, target);
      assert.deepEqual(result.settings.panes.map(({ slotIndex, url }) => ({ slotIndex, url })),
        prev.panes.map(({ slotIndex, url }) => ({ slotIndex, url })));
      assert.deepEqual(syncStageDockOrder(dockOrder, 4, target, main),
        dockOrder.map((slot, column) => (column === index ? main : slot)));
    }
  }
});

test('切主屏跟随静音和独听状态，保留全局静音及其他槽位', () => {
  for (const globalMuted of [true, false]) {
    for (const soloSlotIndex of [null, 0, 1]) {
      const prev = createSettings({ globalMuted, soloSlotIndex });
      const { settings } = promoteStageMainInSettings(prev, 2);
      assert.equal(settings.globalMuted, globalMuted);
      assert.equal(settings.soloSlotIndex, soloSlotIndex === null ? null : 2);
      assert.deepEqual(settings.panes.map((pane) => pane.muted), [true, true, false, true]);
      assert.deepEqual(prev.panes.map((pane) => pane.muted), [false, true, true, true]);
      assert.equal(settings.panes[1], prev.panes[1]);
      assert.equal(settings.panes[3], prev.panes[3]);
    }
  }
});

test('无效目标、已是主屏或常规布局时切换保持原设置对象', () => {
  const prev = createSettings({ stageDockCount: 1, stageMainSlotIndex: 1 });
  for (const slot of [1, 2, 3, 4, -1, 0.5, NaN, '0', undefined]) {
    const result = promoteStageMainInSettings(prev, slot);
    assert.deepEqual(result, { settings: prev, promoted: false, prevMain: 1, nextMain: 1 });
    assert.equal(result.settings, prev);
  }
  const nonStage = createSettings({ layout: '2x2' });
  const result = promoteStageMainInSettings(nonStage, 1);
  assert.deepEqual(result, { settings: nonStage, promoted: false, prevMain: 0, nextMain: 0 });
  assert.equal(result.settings, nonStage);
});

test('增加副屏只在底部顺序末尾追加槽位', () => {
  const prev = createSettings({ stageDockCount: 1, stageMainSlotIndex: 1, soloSlotIndex: 1 });
  const three = resizeStageDockInSettings(prev, 2, [0]);
  const four = resizeStageDockInSettings(three.settings, 9, three.dockOrder);
  assert.deepEqual(three.dockOrder, [0, 2]);
  assert.deepEqual(four.dockOrder, [0, 2, 3]);
  for (const [result, visible] of [[three, 3], [four, 4]]) {
    assert.equal(result.nextVisibleCount, visible);
    assert.equal(result.migratedSlots, null);
    assert.equal(result.settings.stageDockCount, visible - 1);
    assert.equal(result.settings.stageMainSlotIndex, 1);
    assert.equal(result.settings.panes, prev.panes);
    assert.equal(result.settings.soloSlotIndex, 1);
  }
});

test('缩减副屏时保留仍可见的主屏与独听，清理隐藏的独听', () => {
  for (const soloSlotIndex of [null, 0, 3]) {
    const prev = createSettings({ stageMainSlotIndex: 2, soloSlotIndex });
    const result = resizeStageDockInSettings(prev, 2, [1, 3, 0]);
    assert.equal(result.nextVisibleCount, 3);
    assert.equal(result.migratedSlots, null);
    assert.equal(result.settings.stageMainSlotIndex, 2);
    assert.equal(result.settings.soloSlotIndex, soloSlotIndex === 3 ? null : soloSlotIndex);
    assert.equal(result.settings.panes, prev.panes);
    assert.deepEqual(result.dockOrder, [1, 0]);
  }
});

test('主屏所属槽位即将隐藏时，优先迁移到第一个可见空槽', () => {
  const prev = createSettings({ stageMainSlotIndex: 3, soloSlotIndex: 3, globalMuted: true });
  prev.panes[1] = { ...prev.panes[1], url: null, channelId: null };
  prev.panes[2] = { ...prev.panes[2], url: null, channelId: null };
  const result = resizeStageDockInSettings(prev, 2, [2, 0, 1]);
  assert.equal(result.nextVisibleCount, 3);
  assert.deepEqual(result.migratedSlots, { from: 3, to: 1 });
  assert.equal(result.settings.stageMainSlotIndex, 1);
  assert.equal(result.settings.soloSlotIndex, 1);
  assert.equal(result.settings.globalMuted, true);
  assert.deepEqual(result.dockOrder, [2, 0]);
  assert.deepEqual(result.settings.panes, [
    prev.panes[0], { ...prev.panes[3], slotIndex: 1 }, prev.panes[2], { ...prev.panes[1], slotIndex: 3 },
  ]);
  assert.equal(prev.panes[1].url, null);
  assert.equal(prev.panes[3].url, 'https://example.com/3');
});

test('可见槽已满时与最后一个保留的副屏交换，取消被移到隐藏槽的独听', () => {
  const prev = createSettings({ stageMainSlotIndex: 3, soloSlotIndex: 0 });
  const result = resizeStageDockInSettings(prev, 2, [2, 1, 0]);
  assert.deepEqual(result.migratedSlots, { from: 3, to: 0 });
  assert.equal(result.settings.stageMainSlotIndex, 0);
  assert.equal(result.settings.soloSlotIndex, null);
  assert.deepEqual(result.dockOrder, [2, 1]);
  assert.deepEqual(result.settings.panes, [
    { ...prev.panes[3], slotIndex: 0 }, prev.panes[1], prev.panes[2], { ...prev.panes[0], slotIndex: 3 },
  ]);
});

test('缺少可用副屏顺序时迁移到槽 0，保留其他可见槽的独听', () => {
  const prev = createSettings({ stageMainSlotIndex: 3, soloSlotIndex: 1 });
  const result = resizeStageDockInSettings(prev, -1, [3, 2, -1, 0.5]);
  assert.equal(result.nextVisibleCount, 2);
  assert.deepEqual(result.migratedSlots, { from: 3, to: 0 });
  assert.equal(result.settings.stageDockCount, 1);
  assert.equal(result.settings.stageMainSlotIndex, 0);
  assert.equal(result.settings.soloSlotIndex, 1);
  assert.deepEqual(result.dockOrder, [1]);
  assert.equal(result.settings.panes[0].url, prev.panes[3].url);
  assert.equal(result.settings.panes[3].url, prev.panes[0].url);
});
