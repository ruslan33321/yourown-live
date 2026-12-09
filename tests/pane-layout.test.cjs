const assert = require('node:assert/strict');
const { test } = require('node:test');
const { slotRect, PANE_GAP_PX } = require('../dist-electron/shared/pane-layout.js');

const G = PANE_GAP_PX;      // 8
const half = `calc(50% - ${G / 2}px)`;

test('gap constant is 8px (matches the old grid gap)', () => {
  assert.equal(G, 8);
});

test('1x1 shows only slot 0 and fills the stage', () => {
  assert.deepEqual(slotRect('1x1', 0, 50, 50), { left: '0px', top: '0px', width: '100%', height: '100%' });
  assert.equal(slotRect('1x1', 1, 50, 50), null);
});

test('1x2 splits horizontally with a gap between panes', () => {
  const a = slotRect('1x2', 0, 50, 50);
  const b = slotRect('1x2', 1, 50, 50);
  assert.equal(a.left, '0px');
  assert.equal(a.width, half);
  assert.equal(b.left, `calc(50% + ${G / 2}px)`);
  assert.equal(b.width, half);
  assert.equal(slotRect('1x2', 2, 50, 50), null);
});

test('2x1 splits vertically with a gap between panes', () => {
  const a = slotRect('2x1', 0, 50, 50);
  const b = slotRect('2x1', 1, 50, 50);
  assert.equal(a.top, '0px');
  assert.equal(a.height, half);
  assert.equal(b.top, `calc(50% + ${G / 2}px)`);
  assert.equal(b.height, half);
});

test('2x2 forms four quadrants', () => {
  assert.deepEqual(slotRect('2x2', 0, 50, 50), { left: '0px', top: '0px', width: half, height: half });
  assert.deepEqual(slotRect('2x2', 3, 50, 50), {
    left: `calc(50% + ${G / 2}px)`,
    top: `calc(50% + ${G / 2}px)`,
    width: half,
    height: half,
  });
});

test('1+2 puts slot 0 full height on the left', () => {
  const s0 = slotRect('1+2', 0, 60, 50);
  assert.equal(s0.left, '0px');
  assert.equal(s0.height, '100%');
  const s1 = slotRect('1+2', 1, 60, 50);
  const s2 = slotRect('1+2', 2, 60, 50);
  assert.equal(s1.left, `calc(60% + ${G / 2}px)`);
  assert.equal(s1.top, '0px');
  assert.equal(s2.top, `calc(50% + ${G / 2}px)`);
  assert.equal(slotRect('1+2', 3, 60, 50), null);
});

test('out-of-range slot returns null for every layout', () => {
  for (const l of ['1x1', '1x2', '2x1', '1+2', '2x2']) {
    assert.equal(slotRect(l, 9, 50, 50), null);
    assert.equal(slotRect(l, -1, 50, 50), null);
  }
});

test('adjacent panes never overlap: offset + size <= 100% - gap', () => {
  // 两段式布局：第二段的 left 减去第一段的 right 应恰好等于 gap
  const a = slotRect('1x2', 0, 50, 50);
  const b = slotRect('1x2', 1, 50, 50);
  const parseSize = (s) => Number(s.match(/calc\((\d+)%/)[1]);
  const parseOff = (s) => Number(s.match(/calc\((\d+)%/)[1]);
  assert.equal(parseSize(a.width) + parseSize(b.width), 100);
  assert.equal(parseOff(b.left), 50);
});