const assert = require('node:assert/strict');
const { test } = require('node:test');
const { slotRect } = require('../dist-electron/shared/pane-layout.js');

test('1x1 shows only slot 0 full area', () => {
  assert.deepEqual(slotRect('1x1', 0, 50, 50), { left: '0%', top: '0%', width: '100%', height: '100%' });
  assert.equal(slotRect('1x1', 1, 50, 50), null);
});

test('1x2 splits horizontally by colRatio', () => {
  assert.deepEqual(slotRect('1x2', 0, 40, 50), { left: '0%', top: '0%', width: '40%', height: '100%' });
  assert.deepEqual(slotRect('1x2', 1, 40, 50), { left: '40%', top: '0%', width: '60%', height: '100%' });
  assert.equal(slotRect('1x2', 2, 40, 50), null);
});

test('2x1 splits vertically by rowRatio', () => {
  assert.deepEqual(slotRect('2x1', 0, 50, 30), { left: '0%', top: '0%', width: '100%', height: '30%' });
  assert.deepEqual(slotRect('2x1', 1, 50, 30), { left: '0%', top: '30%', width: '100%', height: '70%' });
});

test('2x2 forms four quadrants', () => {
  assert.deepEqual(slotRect('2x2', 0, 50, 50), { left: '0%', top: '0%', width: '50%', height: '50%' });
  assert.deepEqual(slotRect('2x2', 3, 50, 50), { left: '50%', top: '50%', width: '50%', height: '50%' });
});

test('1+2 puts slot 0 full height on the left', () => {
  assert.deepEqual(slotRect('1+2', 0, 60, 50), { left: '0%', top: '0%', width: '60%', height: '100%' });
  assert.deepEqual(slotRect('1+2', 1, 60, 50), { left: '60%', top: '0%', width: '40%', height: '50%' });
  assert.deepEqual(slotRect('1+2', 2, 60, 50), { left: '60%', top: '50%', width: '40%', height: '50%' });
  assert.equal(slotRect('1+2', 3, 60, 50), null);
});

test('out-of-range slot returns null for every layout', () => {
  for (const l of ['1x1', '1x2', '2x1', '1+2', '2x2']) {
    assert.equal(slotRect(l, 9, 50, 50), null);
  }
});
test('extreme ratios stay complementary', () => {
  const a = slotRect('1x2', 0, 20, 50);
  const b = slotRect('1x2', 1, 20, 50);
  assert.equal(a.width, '20%');
  assert.equal(b.left, '20%');
  assert.equal(b.width, '80%');
  const c = slotRect('2x2', 3, 80, 80);
  assert.deepEqual(c, { left: '80%', top: '80%', width: '80%', height: '80%' });
});
