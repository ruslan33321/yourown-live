const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseSuperChatPosition, layoutSuperChat, moveSuperChat,
} = require('../dist-electron/shared/superchat-position.js');

test('默认收纳位置避开顶部工具栏，损坏的配置回退到可拖动状态', () => {
  const initial = { x: 1, y: 0, locked: false };
  for (const value of [null, 'bad', '{}', '{"x":2,"y":0,"locked":true}']) {
    assert.deepEqual(parseSuperChatPosition(value), initial);
  }
  const bar = layoutSuperChat(initial, 800, 450);
  assert.ok(bar.top > 36);
  assert.equal(bar.left + bar.width, 790);
  assert.equal(bar.opensUp, false);
});

test('拖动限制在分屏内，锁定后拖动无效，重新读取保留位置和锁定', () => {
  const start = { x: 1, y: 0, locked: false };
  const bounds = layoutSuperChat(start, 800, 450);
  const moved = moveSuperChat(start, bounds, -999, 999);
  assert.deepEqual(moved, { x: 0, y: 1, locked: false });
  const locked = { ...moved, locked: true };
  assert.deepEqual(parseSuperChatPosition(JSON.stringify(locked)), locked);
  assert.deepEqual(moveSuperChat(locked, bounds, 200, -200), locked);
  const bottom = layoutSuperChat(locked, 800, 450);
  assert.ok(bottom.top + bottom.height <= 450 - 52);
  assert.equal(bottom.opensUp, true);
});

test('按相对位置缩放，收纳按钮和展开内容均留在画面内', () => {
  const center = { x: 0.5, y: 0.5, locked: false };
  for (const [w, h] of [[1920, 1080], [500, 280], [230, 144], [120, 80]]) {
    const bar = layoutSuperChat(center, w, h);
    assert.equal(bar.left + bar.width / 2, w / 2);
    for (const x of [0, 0.5, 1]) {
      for (const y of [0, 0.5, 1]) {
        const pos = { ...center, x, y };
        const box = layoutSuperChat(pos, w, h);
        assert.ok(box.left >= 0 && box.left + box.width <= w);
        assert.ok(box.top >= 0 && box.top + box.height <= h);
        assert.ok(box.panelLeft >= 0 && box.panelLeft + box.panelWidth <= w);
        assert.ok(box.panelTop >= 0 && box.panelTop + box.panelHeight <= h);
        const next = moveSuperChat(pos, box, 0, 0);
        assert.deepEqual(next, pos);
      }
    }
  }
});

test('矮分屏的新留言在按钮侧面显示，不盖住锁或顶部工具栏', () => {
  for (const x of [0, 0.5, 1]) {
    const box = layoutSuperChat({ x, y: 1, locked: true }, 265, 160);
    assert.equal(box.inlineToast, true);
    assert.ok(box.toastLeft >= 0 && box.toastLeft + box.toastWidth <= 265);
    assert.ok(box.toastLeft + box.toastWidth <= box.left || box.toastLeft >= box.left + box.width);
  }
});
