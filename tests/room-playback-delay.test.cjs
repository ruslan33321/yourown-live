const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  estimateFlvDefaultBufferSeconds,
  getBufferedDelayTarget,
  getRoomPlaybackDelaySeconds,
  updateRoomPlaybackDelay,
} = require('../dist-electron/shared/room-playback-delay.js');
const { PlaybackDanmakuQueue } = require('../dist-electron/shared/playback-danmaku-queue.js');

test('房间延迟独立保存，旧配置和非法值按零秒读取', () => {
  assert.equal(getRoomPlaybackDelaySeconds(undefined), 0);
  for (const value of [NaN, Infinity, -1, 5.5, 31, '5', null]) {
    assert.equal(getRoomPlaybackDelaySeconds(value), 0);
  }
  const roomA = 'huya:a';
  const roomB = 'huya:b';
  const original = updateRoomPlaybackDelay(undefined, { roomKey: roomB, seconds: 5 });
  assert.equal(getRoomPlaybackDelaySeconds(original[roomA]), 0);
  const updated = updateRoomPlaybackDelay(original, { roomKey: roomA, seconds: 30 });
  assert.deepEqual(updated, { [roomA]: 30, [roomB]: 5 });
  assert.equal(updateRoomPlaybackDelay(updated, { roomKey: roomA, seconds: 31 }), updated);
  assert.deepEqual(updateRoomPlaybackDelay(updated, { roomKey: roomB, seconds: 0 }), { [roomA]: 30 });
  assert.deepEqual(original, { [roomB]: 5 });
  assert.deepEqual(updateRoomPlaybackDelay({ [roomB]: 99 }, { roomKey: roomB, seconds: 0 }), {});
});

test('延迟定位等待足够缓冲，并避开缓冲空洞与尾端', () => {
  const spans = [[4, 12], [18, 22]];
  const ranges = {
    length: spans.length,
    start: (index) => spans[index][0],
    end: (index) => spans[index][1],
  };
  assert.equal(getBufferedDelayTarget(ranges, 3), null);
  assert.equal(getBufferedDelayTarget(ranges, 4), 4.08);
  assert.equal(getBufferedDelayTarget(ranges, 10), 10);
  assert.equal(getBufferedDelayTarget(ranges, 14), null);
  assert.equal(getBufferedDelayTarget(ranges, 20), 20);
  assert.equal(getBufferedDelayTarget(ranges, 21.9), null);
  assert.equal(getBufferedDelayTarget(ranges, NaN), null);
});

test('FLV 延迟在默认播放基线上累积，预卷足够时也要等待额外时长', () => {
  assert.equal(estimateFlvDefaultBufferSeconds(6, 0, 5), null);
  assert.equal(estimateFlvDefaultBufferSeconds(10, 4.99, 5), null);
  assert.equal(estimateFlvDefaultBufferSeconds(10.5, 5, 5), 5.5);
  assert.equal(estimateFlvDefaultBufferSeconds(30.75, 30, 30), 0.75);
  assert.equal(estimateFlvDefaultBufferSeconds(NaN, 5, 5), null);
});

test('普通弹幕和醒目留言按同一时钟延后，缓冲时暂停投递', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const queue = new PlaybackDanmakuQueue(5000);
  const delivered = [];
  queue.setPlaying(true);
  queue.enqueue(() => delivered.push('弹幕'), true);
  queue.enqueue(() => delivered.push('醒目留言'));
  t.mock.timers.tick(4999);
  assert.deepEqual(delivered, []);
  queue.setPlaying(false);
  t.mock.timers.tick(501);
  assert.equal(queue.presentationTime(), 9999);
  assert.deepEqual(delivered, []);
  queue.setPlaying(true);
  t.mock.timers.tick(1);
  assert.deepEqual(delivered, ['弹幕', '醒目留言']);
  queue.enqueue(() => delivered.push('撤回'));
  t.mock.timers.tick(5000);
  assert.deepEqual(delivered, ['弹幕', '醒目留言', '撤回']);
});

test('重建播放丢弃旧消息，恢复时丢弃过时弹幕并保留醒目留言撤回', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 20_000 });
  const queue = new PlaybackDanmakuQueue(5000);
  const delivered = [];
  queue.setPlaying(true);
  queue.enqueue(() => delivered.push('旧房间消息'));
  queue.reset();
  queue.enqueue(() => delivered.push('过时弹幕'), true);
  queue.enqueue(() => delivered.push('撤回'));
  t.mock.timers.tick(7000);
  assert.deepEqual(delivered, []);
  queue.setPlaying(true);
  t.mock.timers.tick(1);
  assert.deepEqual(delivered, ['撤回']);
});


test('房间别名合并到长号，已设置的长号优先', () => {
  const roomKey = 'bilibili:21452505';
  const aliasKey = 'bilibili:6';
  assert.deepEqual(updateRoomPlaybackDelay({ [aliasKey]: 5 }, { roomKey, aliasKey }), { [roomKey]: 5 });
  assert.deepEqual(
    updateRoomPlaybackDelay({ [aliasKey]: 15, [roomKey]: 5 }, { roomKey, aliasKey }),
    { [roomKey]: 5 }
  );
  assert.deepEqual(
    updateRoomPlaybackDelay({ [aliasKey]: 15, [roomKey]: 5 }, { roomKey, aliasKey, seconds: 0 }),
    {}
  );
});

test('播放落后时同步推迟消息，追上播放目标后恢复设定的延迟', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 30_000 });
  const queue = new PlaybackDanmakuQueue(5000);
  const delivered = [];
  queue.setPlaying(true);
  queue.enqueue(() => delivered.push('弹幕'), true);
  queue.setPlaybackLag(1800);
  t.mock.timers.tick(5000);
  assert.deepEqual(delivered, []);
  queue.setPlaybackLag(0);
  t.mock.timers.tick(1);
  assert.deepEqual(delivered, ['弹幕']);
});
