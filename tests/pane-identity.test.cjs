const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ensurePaneUids, mergeLoadedPanes } = require('../dist-electron/shared/pane-identity.js');

test('fills missing uid on every pane', () => {
  const out = ensurePaneUids([{ slotIndex: 0 }, { slotIndex: 1 }]);
  assert.equal(out.length, 2);
  assert.ok(out.every((x) => typeof x.uid === 'string' && x.uid.length > 0));
  assert.notEqual(out[0].uid, out[1].uid);
});

test('preserves existing unique uids', () => {
  const out = ensurePaneUids([{ uid: 'a' }, { uid: 'b' }]);
  assert.deepEqual(out.map((x) => x.uid), ['a', 'b']);
});

test('regenerates duplicate uids, first occurrence keeps it', () => {
  const out = ensurePaneUids([{ uid: 'dup' }, { uid: 'dup' }]);
  assert.equal(out[0].uid, 'dup');
  assert.notEqual(out[1].uid, 'dup');
});

test('is idempotent', () => {
  const once = ensurePaneUids([{ slotIndex: 0 }, { slotIndex: 1 }]);
  const twice = ensurePaneUids(once);
  assert.deepEqual(twice.map((x) => x.uid), once.map((x) => x.uid));
});

test('empty array returns empty array', () => {
  assert.deepEqual(ensurePaneUids([]), []);
});

test('legacy save: keeps user data, fills uid, forces slotIndex to index', () => {
  const defaults = [{ slotIndex: 0, muted: true }, { slotIndex: 1, muted: true }];
  const saved = [{ url: 'https://live.douyin.com/2', title: 'douyin', muted: false }];
  const out = mergeLoadedPanes(saved, defaults);
  assert.equal(out.length, 1);
  assert.equal(out[0].url, 'https://live.douyin.com/2');
  assert.equal(out[0].title, 'douyin');
  assert.equal(out[0].muted, false);
  assert.equal(out[0].slotIndex, 0);
  assert.ok(out[0].uid && out[0].uid.length > 0);
});

test('mergeLoadedPanes keeps existing uid and dedupes across panes', () => {
  const defaults = [{ slotIndex: 0 }, { slotIndex: 1 }];
  const saved = [{ uid: 'same', slotIndex: 9 }, { uid: 'same', slotIndex: 9 }];
  const out = mergeLoadedPanes(saved, defaults);
  assert.equal(out[0].slotIndex, 0);
  assert.equal(out[1].slotIndex, 1);
  assert.equal(out[0].uid, 'same');
  assert.notEqual(out[1].uid, out[0].uid);
});

test('treats empty, blank and non-string uid as missing', () => {
  assert.notEqual(ensurePaneUids([{ uid: '' }])[0].uid, '');
  assert.notEqual(ensurePaneUids([{ uid: '   ' }])[0].uid.trim(), '');
  assert.equal(typeof ensurePaneUids([{ uid: 123 }])[0].uid, 'string');
});

test('does not mutate the input array', () => {
  const input = [{ slotIndex: 0 }];
  ensurePaneUids(input);
  assert.equal(input[0].uid, undefined);
});

test('mergeLoadedPanes overrides a wrong saved slotIndex', () => {
  const out = mergeLoadedPanes([{ slotIndex: 7 }, { slotIndex: 7 }], [{ slotIndex: 0 }, { slotIndex: 1 }]);
  assert.deepEqual(out.map((x) => x.slotIndex), [0, 1]);
});

test('mergeLoadedPanes keeps user preference fields', () => {
  const out = mergeLoadedPanes(
    [{ volume: 0.3, webZoom: 'auto', danmakuEnabled: false }],
    [{ slotIndex: 0, muted: true }]
  )[0];
  assert.equal(out.volume, 0.3);
  assert.equal(out.webZoom, 'auto');
  assert.equal(out.danmakuEnabled, false);
  assert.equal(out.muted, true);
});
