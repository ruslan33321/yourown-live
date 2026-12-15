const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { readFileSync } = require('node:fs');
const { Readable, Writable } = require('node:stream');
const { setImmediate: tick } = require('node:timers/promises');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const path = require('node:path');
const ts = require('typescript');

const { CastServer } = require('../dist-electron/main/cast-server.js');
const streamExtractor = require('../dist-electron/main/stream-extractor.js');
const {
  MAX_ROOM_SUPER_CHATS,
  MAX_ROOM_SUPER_CHAT_TOMBSTONES,
  canDisplaySuperChatProjection,
  updateSuperChatProjectionState,
} = require('../dist-electron/shared/superchat.js');

// 只替换 Electron 窗体，保留真实斗鱼发送器与页面提交脚本。
const electron = require.resolve('electron');
const originalElectron = require.cache[electron];
const makeWindow = { current: undefined };
require.cache[electron] = { exports: { BrowserWindow: class {
  constructor() { return makeWindow.current(); }
} } };
const { DanmakuManager } = require('../dist-electron/main/danmaku-manager.js');
if (originalElectron) require.cache[electron] = originalElectron;
else delete require.cache[electron];

const ORIGIN = 'http://127.0.0.1:29527';
const CANCELLED = '当前直播间已切换，已取消发送';
const PAD_SC_API = '/cast/api/pad/superchat?slotIndex=';
const roomKey = roomId => `bilibili:${roomId}`;
const leaseId = (deviceId, slotIndex) => `pad:${deviceId}:slot-${slotIndex}`;
const padLease = (deviceId, slotIndex) => ({
  leaseId: leaseId(deviceId, slotIndex), kind: 'cast', receiverId: deviceId, slotIndex,
  includeSelfMark: true, structuredSuperChat: true,
});
const sc = (id, extra = {}) => ({ id, user: '观众', text: id, price: 50, ...extra });
const send = (cmdId, slotIndex, expectedEpoch, extra = {}) => ({
  type: 'PAD_SEND_DANMAKU', cmdId, slotIndex, expectedEpoch, text: '测试弹幕', ...extra,
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

class Socket extends EventEmitter {
  readyState = 1;
  frames = [];
  ping() {}
  send(data) {
    const frame = JSON.parse(data);
    this.frames.push(frame);
    this.emit('frame', frame);
  }
  close(code) {
    this.code = code;
    this.readyState = 3;
    this.emit('close', code);
  }
  terminate() { this.close(1006); }
  dispatch(frame) { this.emit('message', JSON.stringify(frame)); }
  ofType(type) { return this.frames.filter(frame => frame.type === type); }
  latest(type) { return this.ofType(type).at(-1); }
  waitFor(predicate) {
    const received = this.frames.findLast(predicate);
    if (received) return Promise.resolve(received);
    return new Promise(resolve => {
      const listener = frame => {
        if (!predicate(frame)) return;
        this.off('frame', listener);
        resolve(frame);
      };
      this.on('frame', listener);
    });
  }
  command(frame) {
    const ack = this.waitFor(message => message.type === 'PAD_ACK' && message.cmdId === frame.cmdId);
    this.dispatch(frame);
    return ack;
  }
}

function createManager(t, options = {}) {
  const desktop = { batches: [], sc: [], status: [] };
  const manager = new DanmakuManager({
    emitBatch: batch => desktop.batches.push(batch),
    emitSuperChat: event => desktop.sc.push(event),
    emitStatus: status => desktop.status.push(status),
    ...options,
  });
  const connectEntry = t.mock.method(manager, 'connectEntry', async () => {});
  t.after(() => manager.stopAll());
  return { manager, desktop, connectEntry };
}

function castFixture(t, manager, padSessionOptions = {}) {
  const server = new CastServer({
    distDir: path.join(__dirname, '../dist'),
    getPersistedState: () => ({ channels: [], settings: { panes: [] } }),
    resolveStream: async req => ({
      ok: true, status: 'live', platform: req.platform, roomId: req.roomId,
      flvUrl: 'https://cdn.example.org/live.flv', referer: 'https://live.bilibili.com/',
      qualities: [{ id: '80', label: '高清', active: true }],
      lines: [{ id: 'A', label: '线路 A', active: true }],
    }),
    danmakuManager: manager,
    watchStatsTracker: { clearExternalLeases() {}, updateExternalLease() {} },
    padSessionOptions,
  });
  server.bindAddress = '127.0.0.1';
  server.actualPort = 29527;
  server.httpServer = { close: done => done() };
  server.enabled = true;
  t.after(() => server.shutdown());

  const request = async (url, { body, cookie, origin } = {}) => {
    const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
      url, method: body ? 'POST' : 'GET', socket: { remoteAddress: '127.0.0.1' },
      headers: { host: new URL(ORIGIN).host, cookie, origin: origin ?? (body ? ORIGIN : undefined) },
    });
    const chunks = [];
    const res = new Writable({ write(data, _encoding, done) { chunks.push(data); done(); } });
    res.writeHead = (status, headers = {}) => { res.status = status; res.headers = headers; };
    const finished = once(res, 'finish');
    await server.handleHttpRequest(req, res);
    await finished;
    return { status: res.status, headers: res.headers, data: JSON.parse(Buffer.concat(chunks).toString()) };
  };

  const pair = async (role = 'pad') => {
    const { status, data } = await request('/cast/api/pair/request', { body: { role } });
    assert.equal(status, 200);
    server.respondPairing(data.requestId, true);
    const claim = await request('/cast/api/pair/claim', {
      body: { requestId: data.requestId, claimSecret: data.claimSecret },
    });
    assert.equal(claim.status, 200);
    const cookie = [claim.headers['Set-Cookie']].flat()[0].split(';')[0];
    const session = await request(`/cast/api/session?role=${role}`, { cookie });
    assert.equal(session.data.authenticated, true);
    return { cookie, deviceId: session.data.deviceId };
  };

  const connect = async ({ cookie }, hello = {}) => {
    const ws = new Socket();
    const socket = Object.assign(new EventEmitter(), {
      write(response) { this.rejection = response; },
      destroy() { this.emit('close'); },
    });
    server.handleWsUpgrade(
      { handleUpgrade(_req, _socket, _head, accept) { accept(ws); } },
      { url: '/cast/ws?role=pad', headers: { origin: ORIGIN, cookie, host: new URL(ORIGIN).host } },
      socket, Buffer.alloc(0)
    );
    assert.equal(socket.rejection, undefined);
    ws.dispatch({ type: 'PAD_HELLO', mode: 'connect', codecs: { flvMse: true }, ...hello });
    await ws.waitFor(frame => frame.type === 'PAD_WELCOME');
    return ws;
  };
  return { server, pair, connect, request };
}

async function open(ws, slotIndex, roomId, platform = 'bilibili') {
  const ack = await ws.command({
    type: 'PAD_OPEN_SLOT', cmdId: `open-${slotIndex}-${ws.frames.length}`, slotIndex,
    playRef: { kind: 'room', platform, roomId },
  });
  assert.equal(ack.ok, true, ack.error);
  return ws.latest('PAD_SLOT_STREAM').stream;
}

function addSc(manager, entry, items = [], deletedIds = []) {
  manager.applyDecodedSuperChats(entry, items, deletedIds, { projectToDanmaku: true });
}

test('同设备两槽同房独立收包，绑定先于首状态，关槽后 TV 和桌面继续接收', { timeout: 4000 }, async t => {
  const { manager, desktop, connectEntry } = createManager(t);
  const { server, pair, connect } = castFixture(t, manager);
  const pad = await pair();
  const ws = await connect(pad);
  const slot0 = await open(ws, 0, '100');
  await open(ws, 1, '101');
  const slot1 = await open(ws, 1, '100');
  assert.equal(slot0.danmakuDeliveryRoomKey, roomKey('100'));
  assert.equal(slot1.danmakuDeliveryRoomKey, roomKey('100'));
  assert.notEqual(slot0.danmakuLeaseGeneration, slot1.danmakuLeaseGeneration);
  for (const slot of [slot0, slot1]) {
    const publishedAt = ws.frames.findIndex(frame => frame.type === 'PAD_SLOT_STREAM' &&
      frame.slotIndex === slot.slotIndex && frame.stream.danmakuLeaseGeneration === slot.danmakuLeaseGeneration);
    const statusAt = ws.frames.findIndex(frame => frame.type === 'PAD_DANMAKU_STATUS' &&
      frame.slotIndex === slot.slotIndex && frame.leaseGeneration === slot.danmakuLeaseGeneration);
    assert.ok(publishedAt >= 0 && statusAt > publishedAt);
  }
  assert.equal(connectEntry.mock.callCount(), 2);

  const tv = await pair('tv');
  const tvWs = new Socket();
  const tvDevice = server.pairedDevices.get(tv.deviceId);
  tvDevice.connected = true;
  tvDevice.wsClients.add(tvWs);
  server.currentStream = { status: 'live', platform: 'bilibili', roomId: '100' };
  await manager.acquireLease({
    leaseId: `tv:${tv.deviceId}`, kind: 'cast', receiverId: tv.deviceId, slotIndex: 0,
  }, 'bilibili', '100');
  await manager.startSlot(2, 'bilibili', '100');
  manager.setLocalAuthorUid('bilibili', '456');
  const room = manager.rooms.get(roomKey('100'));
  const batches = ws.waitFor(frame => frame.type === 'PAD_DANMAKU_BATCH' && frame.slotIndex === 1);
  manager.enqueueRoom(room, '自己', '普通弹幕', undefined, 456);
  addSc(manager, room, [sc('同房 SC', { uid: '456' })]);
  await batches;
  assert.equal(ws.ofType('PAD_DANMAKU_BATCH').length, 2);
  for (const [slot, frame] of [slot0, slot1].map(slot => [
    slot, ws.ofType('PAD_DANMAKU_BATCH').find(frame => frame.slotIndex === slot.slotIndex),
  ])) {
    assert.equal(frame.leaseGeneration, slot.danmakuLeaseGeneration);
    assert.equal(frame.deliveryRoomKey, slot.danmakuDeliveryRoomKey);
    assert.equal(frame.roomId, '100');
    assert.equal(frame.platform, 'bilibili');
    assert.equal(frame.batch.length, 2);
    assert.ok(frame.batch.every(message => message.isSelf && !Object.hasOwn(message, 'uid')));
    assert.equal(frame.batch.find(message => message.superChat)?.superChat.id, '同房 SC');
  }
  assert.equal(ws.ofType('PAD_SUPERCHAT_EVENT').length, 2);
  const tvBatch = tvWs.latest('TV_DANMAKU_BATCH').batch;
  assert.deepEqual(tvBatch.map(message => message.text), ['普通弹幕', '[SC ¥50] 同房 SC']);
  assert.ok(tvBatch.every(message => !Object.hasOwn(message, 'uid') &&
    !Object.hasOwn(message, 'isSelf') && !Object.hasOwn(message, 'superChat')));
  assert.ok(desktop.batches[0].every(message => message.slotIndex === 2 && message.isSelf));

  const mediaOptions = server.padSessions.options;
  const resolveStream = mediaOptions.resolveStream;
  t.mock.method(mediaOptions, 'resolveStream', async request => ({
    ...await resolveStream(request),
    ...(request.qualityId === '80' ? { canonicalRoomId: '100000' } : {}),
  }));
  let epoch = slot0.mediaEpoch;
  for (const [type, extra] of [
    ['PAD_SELECT_QUALITY', { qualityId: '80' }],
    ['PAD_SELECT_LINE', { lineId: 'A' }],
    ['PAD_SET_PLAYBACK_INTENT', { mode: 'suspended' }],
    ['PAD_SET_PLAYBACK_INTENT', { mode: 'active' }],
  ]) {
    assert.equal((await ws.command({
      type, cmdId: `media-${type}-${extra.mode ?? epoch}`, slotIndex: 0, expectedEpoch: epoch, ...extra,
    })).ok, true);
    const snapshot = ws.latest('PAD_SLOT_STREAM').stream;
    assert.equal(snapshot.mediaEpoch, epoch + (extra.mode === 'suspended' ? 0 : 1));
    assert.equal(snapshot.playbackIntent, extra.mode ?? 'active');
    assert.equal(snapshot.roomId, '100000');
    epoch = snapshot.mediaEpoch;
    assert.equal(snapshot.danmakuLeaseGeneration, slot0.danmakuLeaseGeneration);
    assert.equal(snapshot.danmakuDeliveryRoomKey, slot0.danmakuDeliveryRoomKey);
  }
  assert.equal(connectEntry.mock.callCount(), 2);
  assert.equal((await ws.command({ type: 'PAD_CLOSE_SLOT', cmdId: 'close', slotIndex: 1 })).ok, true);
  assert.equal(manager.getLeaseSuperChatSnapshot(leaseId(pad.deviceId, 1)), null);
  assert.equal(manager.rooms.get(roomKey('100')), room);
  assert.equal(room.leases.size, 3);
  const newBatch = ws.waitFor(frame => frame.type === 'PAD_DANMAKU_BATCH' &&
    frame.batch.some(message => message.text === '关槽后的弹幕'));
  manager.enqueueRoom(room, '自己', '关槽后的弹幕', undefined, '456');
  assert.equal((await newBatch).slotIndex, 0);
  assert.equal(ws.latest('PAD_DANMAKU_BATCH').roomId, '100000');
  assert.equal(ws.ofType('PAD_DANMAKU_BATCH').length, 3);
  assert.equal(tvWs.latest('TV_DANMAKU_BATCH').batch[0].text, '关槽后的弹幕');
  assert.equal(desktop.batches.at(-1)[0].text, '关槽后的弹幕');
});

test('Pad 租约 A→B→A 和同房重开递增代次，终止状态保留旧代次，规范房号空存储仍通知', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  const calls = [];
  const { manager } = createManager(t, {
    emitCastBatch: () => assert.fail('Pad 不应进入 TV 批次回调'),
    emitCastStatus: () => assert.fail('Pad 不应进入 TV 状态回调'),
    emitCastLeaseBatch: (_lease, generation, key, batch) => calls.push(['batch', generation, key, batch]),
    emitCastLeaseStatus: (_lease, generation, key, status) => calls.push(['status', generation, key, status.state]),
    emitCastSuperChat: (_lease, generation, key, event) => calls.push(['sc', generation, key, event]),
  });
  const lease = padLease('device', 0);
  const acquire = async (id, generation) => {
    const binding = { leaseGeneration: generation, deliveryRoomKey: roomKey(id) };
    const result = await manager.acquireLease(lease, 'bilibili', id, false, published => {
      assert.deepEqual(published, binding);
      assert.equal(manager.getLeaseSuperChatSnapshot(lease.leaseId).leaseGeneration, generation);
      calls.push(['published', generation, roomKey(id)]);
    });
    assert.deepEqual(result, { ok: true, ...binding });
    assert.deepEqual(calls.at(-2), ['published', generation, roomKey(id)]);
    assert.deepEqual(calls.at(-1), ['status', generation, roomKey(id), 'connecting']);
  };
  await acquire('6', 1);
  const firstRoom = manager.rooms.get(roomKey('6'));
  manager.enqueueRoom(firstRoom, '自己', '旧批次');
  const staleBucket = manager.pendingByLease.get(lease.leaseId);
  assert.equal(staleBucket.leaseGeneration, 1);
  manager.releaseLease(lease.leaseId);
  assert.deepEqual(calls.at(-1), ['status', 1, roomKey('6'), 'disconnected']);
  await acquire('7', 2);
  await acquire('6', 3);
  assert.ok(calls.some(call => call.join() === ['status', 2, roomKey('7'), 'disconnected'].join()));
  manager.releaseLease(lease.leaseId);
  await acquire('6', 4);

  // 模拟已从队列取出、但发送前发生了重绑的旧批次。
  manager.pendingByLease.set(lease.leaseId, staleBucket);
  t.mock.timers.tick(120);
  assert.ok(calls.every(call => call[0] !== 'batch'));
  const room = manager.rooms.get(roomKey('6'));
  manager.bindCanonicalRoomKey(room, 'bilibili', '21452505');
  manager.enqueueRoom(room, '自己', '新批次');
  t.mock.timers.tick(120);
  const [[, generation, deliveryKey, event]] = calls.filter(call => call[0] === 'sc');
  assert.equal(generation, 4);
  assert.equal(deliveryKey, roomKey('6'));
  assert.deepEqual(event, {
    slotIndex: 0, deliveryRoomKey: roomKey('6'), platform: 'bilibili', roomKey: roomKey('21452505'),
    leaseGeneration: 4, revision: 0, resyncRequired: true,
  });
  assert.equal(calls.find(call => call[0] === 'batch')[3][0].text, '新批次');
  assert.deepEqual(manager.getLeaseSuperChatSnapshot(lease.leaseId).items, []);
  manager.releaseLease(lease.leaseId);
  assert.equal(manager.leaseGenerationById.get(lease.leaseId), 4);
  manager.releaseReceiverLeases('device');
  await acquire('6', 1);
});

test('桌面隐藏时保留 Pad 两类刷新定时器，恢复只重同步桌面及空存储升级房间', { timeout: 4000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  const { manager, desktop } = createManager(t);
  const { pair, connect } = castFixture(t, manager);
  const ws = await connect(await pair());
  await open(ws, 0, '100');
  await open(ws, 1, '6');
  await manager.startSlot(0, 'bilibili', '100');
  await manager.startSlot(1, 'bilibili', '6');
  const room = manager.rooms.get(roomKey('100'));
  addSc(manager, room, [sc('隐藏前')]);
  manager.enqueueRoom(room, '观众', '隐藏前的普通弹幕');
  t.mock.timers.tick(79);
  manager.setRendererHidden(true);
  t.mock.timers.tick(1);
  assert.equal(ws.latest('PAD_SUPERCHAT_EVENT').event.upserts[0].id, '隐藏前');
  assert.deepEqual(desktop.sc, []);

  addSc(manager, room, [sc('隐藏中')]);
  manager.enqueueRoom(room, '观众', '隐藏中的普通弹幕');
  manager.bindCanonicalRoomKey(manager.rooms.get(roomKey('6')), 'bilibili', '21452505');
  t.mock.timers.tick(120);
  const scEvents = ws.ofType('PAD_SUPERCHAT_EVENT');
  assert.deepEqual(scEvents.filter(frame => frame.slotIndex === 0).map(frame => frame.event.upserts[0].id),
    ['隐藏前', '隐藏中']);
  assert.equal(scEvents.find(frame => frame.slotIndex === 1).event.revision, 0);
  assert.equal(scEvents.find(frame => frame.slotIndex === 1).event.resyncRequired, true);
  const texts = ws.ofType('PAD_DANMAKU_BATCH').flatMap(frame => frame.batch.map(message => message.text));
  assert.deepEqual(texts, ['隐藏前', '隐藏前的普通弹幕', '隐藏中', '隐藏中的普通弹幕']);
  assert.deepEqual(desktop.batches, []);
  assert.deepEqual(desktop.sc, []);

  manager.setRendererHidden(false);
  t.mock.timers.tick(80);
  assert.equal(ws.ofType('PAD_SUPERCHAT_EVENT').length, scEvents.length);
  assert.deepEqual(desktop.sc.map(event => [event.slotIndex, event.roomKey, event.revision, event.resyncRequired]), [
    [0, roomKey('100'), 2, true], [1, roomKey('21452505'), 0, true],
  ]);
});

test('撤回即时广播，覆盖未入库、已投影和已淘汰的 SC，并抑制重复撤回', { timeout: 4000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  const { manager } = createManager(t);
  const { pair, connect } = castFixture(t, manager);
  const ws = await connect(await pair());
  await open(ws, 0, '100');
  const room = manager.rooms.get(roomKey('100'));
  addSc(manager, room, [], ['early']);
  assert.deepEqual(ws.latest('PAD_SUPERCHAT_EVENT').event.deletedIds, ['early']);
  addSc(manager, room, [sc('early'), sc('late'), sc('queued')]);
  addSc(manager, room, [], ['queued']);
  t.mock.timers.tick(120);
  assert.deepEqual(ws.latest('PAD_DANMAKU_BATCH').batch.map(message => message.superChat.id), ['late']);
  addSc(manager, room, [], ['late']);
  assert.deepEqual(ws.latest('PAD_SUPERCHAT_EVENT').event.deletedIds, ['late']);

  addSc(manager, room, [sc('evicted', { ts: 1 })]);
  t.mock.timers.tick(120);
  const flood = Array.from({ length: MAX_ROOM_SUPER_CHATS }, (_, i) => sc(`replacement-${i}`));
  addSc(manager, room, flood);
  const store = manager.roomSuperChats.get(room.roomKey);
  assert.equal(store.items.has('evicted'), false);
  addSc(manager, room, [], ['evicted']);
  assert.deepEqual(ws.latest('PAD_SUPERCHAT_EVENT').event.deletedIds, ['evicted']);
  const count = ws.ofType('PAD_SUPERCHAT_EVENT').length;
  addSc(manager, room, [], ['evicted']);
  assert.equal(ws.ofType('PAD_SUPERCHAT_EVENT').length, count);
  addSc(manager, room, [], Array.from({ length: 150 }, (_, i) => `unknown-${i}`));
  assert.equal(store.deletedIds.size, MAX_ROOM_SUPER_CHAT_TOMBSTONES);
  assert.equal(ws.latest('PAD_SUPERCHAT_EVENT').event.deletedIds.length, 150);
});

test('Overlay 零延迟过滤早到撤回、清理晚到撤回和重同步前的投影，墓碑跨重同步保留', () => {
  let state = { revokedIds: new Set(), resyncVersion: 0 };
  const project = (ids, version = state.resyncVersion) =>
    ids.filter(id => canDisplaySuperChatProjection(state, id, version));
  state = updateSuperChatProjectionState(state, { deletedIds: ['early'] });
  let visible = project(['early', 'late', 'sc-before-resync', undefined]);
  assert.deepEqual(visible, ['late', 'sc-before-resync', undefined]);
  state = updateSuperChatProjectionState(state, { deletedIds: ['late'] });
  visible = project(visible);
  assert.deepEqual(visible, ['sc-before-resync', undefined]);
  const queuedVersion = state.resyncVersion;
  state = updateSuperChatProjectionState(state, { resyncRequired: true });
  assert.deepEqual(project(visible, queuedVersion), [undefined]);
  assert.deepEqual(project(['early', 'late', 'sc-after-resync']), ['sc-after-resync']);
  state = updateSuperChatProjectionState(state, { deletedIds: Array.from({ length: 501 }, (_, i) => `sc-${i}`) });
  assert.equal(state.revokedIds.size, 250);
  assert.deepEqual(project(['sc-0', 'sc-500']), ['sc-0']);
});

function mountScrollingOverlay({ browser = true, delayQueue } = {}) {
  const file = path.join(__dirname, '../src/renderer/components/DanmakuOverlay.tsx');
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const hooks = [];
  let cursor = 0;
  let effects = [];
  const nextHook = () => hooks[cursor++] ??= {};
  const changed = (before, after) => !before || !after || before.length !== after.length ||
    before.some((value, index) => !Object.is(value, after[index]));
  const memoize = (factory, deps) => {
    const hook = nextHook();
    if (changed(hook.deps, deps)) {
      hook.value = factory();
      hook.deps = deps;
    }
    return hook.value;
  };
  const useEffect = (effect, deps) => {
    const hook = nextHook();
    if (!changed(hook.deps, deps)) return;
    hook.deps = deps;
    effects.push(() => {
      hook.cleanup?.();
      hook.cleanup = effect();
    });
  };
  const react = {
    memo: render => render,
    useRef: initial => {
      const hook = nextHook();
      return hook.ref ??= { current: initial };
    },
    useState: initial => {
      const hook = nextHook();
      if (!Object.hasOwn(hook, 'state')) hook.state = initial;
      return [hook.state, value => { hook.state = typeof value === 'function' ? value(hook.state) : value; }];
    },
    useMemo: memoize,
    useCallback: (callback, deps) => memoize(() => callback, deps),
    useEffect,
    useLayoutEffect: useEffect,
  };
  const visibility = new EventEmitter();
  const raf = new Map();
  let nextFrame = 0;
  let now = 100;
  let batchListener, scListener;
  const painted = [], clearCalls = [];
  const rect = { left: 0, top: 0, width: 640, height: 180 };
  const canvas = {
    width: 0, height: 0,
    getBoundingClientRect: () => rect,
    getContext: () => ({
      setTransform() {},
      clearRect(...args) { clearCalls.push(args); painted.length = 0; },
      measureText: () => ({ width: 80 }),
      drawImage(sprite, _sx, _sy, _sw, _sh, x, y) { painted.push({ text: sprite.text, x, y }); },
    }),
  };
  const jsx = (tag, props) => {
    if (tag === 'canvas') props.ref.current = canvas;
    return { tag, props };
  };
  const document = {
    documentElement: {},
    hidden: false,
    createElement() {
      const sprite = { width: 0, height: 0 };
      return Object.assign(sprite, {
        getContext: () => ({ setTransform() {}, strokeText() {}, fillText(text) { sprite.text = text; } }),
      });
    },
    addEventListener: visibility.on.bind(visibility),
    removeEventListener: visibility.off.bind(visibility),
  };
  const window = {
    devicePixelRatio: 2,
    requestAnimationFrame(callback) { raf.set(++nextFrame, callback); return nextFrame; },
    cancelAnimationFrame(id) { raf.delete(id); },
    livehub: {
      onDanmakuBatch(listener) { batchListener = listener; return () => {}; },
    },
  };
  class Video {}
  const listeners = new EventEmitter();
  const playerRef = { current: {
    clientWidth: rect.width, clientHeight: rect.height,
    getBoundingClientRect: () => rect,
    addEventListener: listeners.on.bind(listeners),
    removeEventListener: listeners.off.bind(listeners),
  } };
  const subscribeBatch = (_slot, listener) => { batchListener = listener; return () => {}; };
  const subscribeSc = (_slot, listener) => { scListener = listener; return () => {}; };
  const deps = {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: Symbol('Fragment') },
    'lucide-react': {},
    './SuperChatPanel': { subscribeSlotSuperChat: subscribeSc },
  };
  const exports = {};
  runInNewContext(outputText, {
    exports, window, document, HTMLVideoElement: Video,
    getComputedStyle: () => ({ fontFamily: 'system-ui, sans-serif' }),
    ResizeObserver: class { observe() {} disconnect() {} },
    require: id => deps[id] ?? require(id.replace('../../shared/', '../dist-electron/shared/') + '.js'),
  });
  const render = (touchLocked = false) => {
    cursor = 0;
    effects = [];
    const tree = exports.DanmakuOverlay({
      slotIndex: 0, platform: 'bilibili', enabled: true, playerRef, touchLocked, delayQueue,
      onSendDanmaku: async () => ({ ok: true }),
      ...(browser ? { subscribeBatch, subscribeSuperChat: subscribeSc } : {}),
    });
    effects.forEach(effect => effect());
    return tree.props.children[1];
  };
  const frame = () => {
    const callbacks = [...raf.values()];
    raf.clear();
    now += 40;
    callbacks.forEach(callback => callback(now));
  };
  return {
    render, frame, painted, clearCalls, raf,
    post(id) { batchListener([{ slotIndex: 0, id: `message-${id}`, text: id, superChat: { id, priceLabel: '¥50' } }]); },
    sc: event => scListener(event),
    setHidden(hidden) { document.hidden = hidden; visibility.emit('visibilitychange'); },
    click(x, y) {
      listeners.emit('click', { target: new Video(), button: 0, detail: 1, clientX: x, clientY: y });
    },
  };
}

test('Canvas 撤回最后一条 SC 后清屏，隐藏时收到重同步也会在恢复可见时清屏', () => {
  const overlay = mountScrollingOverlay();
  overlay.render();
  overlay.post('撤回');
  overlay.frame();
  assert.equal(overlay.painted[0].text, '[SC ¥50] 撤回');
  const beforeRevocation = overlay.clearCalls.length;
  overlay.sc({ deletedIds: ['撤回'] });
  overlay.frame();
  assert.deepEqual(overlay.painted, []);
  assert.deepEqual(overlay.clearCalls.slice(beforeRevocation), [[0, 0, 640, 180]]);
  assert.equal(overlay.raf.size, 0);

  overlay.post('重同步');
  overlay.frame();
  assert.equal(overlay.painted[0].text, '[SC ¥50] 重同步');
  overlay.setHidden(true);
  overlay.sc({ resyncRequired: true });
  assert.equal(overlay.raf.size, 0);
  overlay.setHidden(false);
  overlay.frame();
  assert.deepEqual(overlay.painted, []);
  assert.equal(overlay.raf.size, 0);
});

test('桌面 IPC 恢复通知保留排队中的延迟 SC，Pad 重同步清理旧投影', () => {
  for (const browser of [false, true]) {
    const deliveries = [];
    const overlay = mountScrollingOverlay({
      browser, delayQueue: { enqueue: deliver => deliveries.push(deliver) },
    });
    overlay.render();
    overlay.post('延迟中的 SC');
    assert.equal(deliveries.length, 1);
    overlay.sc({ resyncRequired: true });
    for (const deliver of deliveries) deliver();
    assert.equal(overlay.raf.size, browser ? 0 : 1);
    overlay.frame();
    assert.deepEqual(overlay.painted.map(item => item.text), browser ? [] : ['[SC ¥50] 延迟中的 SC']);
  }
});

test('Canvas 触控锁清除 +1 命中，解锁后需要新绘制帧才能重新命中', () => {
  const overlay = mountScrollingOverlay();
  overlay.render();
  overlay.post('可复读');
  for (let i = 0; i < 10; i++) overlay.frame();
  const [{ x, y }] = overlay.painted;
  overlay.click(x + 8, y + 8);
  assert.equal(overlay.render().props['aria-label'], '弹幕 +1');
  overlay.render(true);
  overlay.click(x + 8, y + 8);
  assert.ok(!overlay.render(true));
  overlay.render(false);
  overlay.click(x + 8, y + 8);
  assert.ok(!overlay.render(false));
  overlay.frame();
  const [current] = overlay.painted;
  overlay.click(current.x + 8, current.y + 8);
  assert.equal(overlay.render(false).props['aria-label'], '弹幕 +1');
});

test('Pad SC HTTP 快照校验设备、槽位、租约代次与投递房间，重连仅向当前主控投递', { timeout: 4000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  const { manager } = createManager(t);
  const { server, pair, connect, request } = castFixture(t, manager);
  const pad = await pair();
  const other = await pair();
  const ws = await connect(pad);
  const slot = await open(ws, 2, '6');
  await open(ws, 0, '7');
  const room = manager.rooms.get(roomKey('6'));
  manager.bindCanonicalRoomKey(room, 'bilibili', '21452505');
  addSc(manager, room, [sc('快照数据', { uid: 456 })]);
  const url = PAD_SC_API + '2';
  const matchingQuery = `&leaseGen=${slot.danmakuLeaseGeneration}&roomKey=${encodeURIComponent(slot.danmakuDeliveryRoomKey)}`;
  const fetchSnapshot = async suffix => (await request(url + suffix, pad)).data;
  const expected = manager.getLeaseSuperChatSnapshot(leaseId(pad.deviceId, 2));
  assert.deepEqual(await fetchSnapshot(matchingQuery), { ok: true, snapshot: expected });
  assert.equal(expected.roomKey, roomKey('21452505'));
  assert.equal(expected.deliveryRoomKey, roomKey('6'));
  assert.equal(expected.items[0].id, '快照数据');
  assert.ok(!Object.hasOwn(expected.items[0], 'uid'));
  const stale = { ok: true, stale: true, snapshot: null };
  assert.deepEqual(await fetchSnapshot('&leaseGen=0'), stale);
  assert.deepEqual(await fetchSnapshot('&roomKey=bilibili%3A7'), stale);
  assert.deepEqual(await fetchSnapshot('&roomKey=bilibili%3A21452505'), stale);
  assert.deepEqual((await request(url, other)).data, { ok: true, snapshot: null });
  assert.equal((await request(url)).status, 401);
  assert.equal((await request(url, { ...pad, origin: 'http://outside.example' })).status, 403);

  t.mock.timers.tick(120);
  const controllerToken = ws.latest('PAD_WELCOME').controllerToken;
  ws.close(1006);
  addSc(manager, room, [], ['快照数据']);
  const resumed = await connect(pad, { mode: 'resume', controllerToken });
  const sync = resumed.ofType('PAD_SUPERCHAT_EVENT').find(frame => frame.slotIndex === 2);
  assert.equal(sync.event.resyncRequired, true);
  assert.equal(sync.leaseGeneration, slot.danmakuLeaseGeneration);
  const count = resumed.frames.length;
  const padController = server.padSessions;
  padController.handleDanmakuStatus(padLease(pad.deviceId, 2), 99, room.roomKey, { state: 'connected' });
  padController.handleDanmakuBatch(padLease(pad.deviceId, 2), slot.danmakuLeaseGeneration, roomKey('8'), [{}]);
  assert.equal(resumed.frames.length, count);
  const oldCount = ws.frames.length;
  manager.enqueueRoom(room, '观众', '重连后的弹幕');
  t.mock.timers.tick(120);
  assert.equal(ws.frames.length, oldCount);
  assert.equal(resumed.latest('PAD_DANMAKU_BATCH').batch[0].text, '重连后的弹幕');
  assert.deepEqual((await fetchSnapshot(matchingQuery)).snapshot.items, []);
  await resumed.command({ type: 'PAD_CLOSE_SLOT', cmdId: 'close', slotIndex: 2 });
  assert.deepEqual(await fetchSnapshot(matchingQuery), stale);
  assert.deepEqual(await fetchSnapshot(''), { ok: true, snapshot: null });
});

test('断线宽限期满仍保留已配对 Pad 的弹幕代次，吊销设备才清理代次', { timeout: 4000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  const { manager } = createManager(t);
  const { server, pair, connect } = castFixture(t, manager, { disconnectGraceMs: 50 });
  const pad = await pair();
  const ws = await connect(pad);
  const first = await open(ws, 0, '100');
  const id = leaseId(pad.deviceId, 0);
  ws.close(1006);
  t.mock.timers.tick(50);
  assert.equal(server.padSessions.activeSlotCount(pad.deviceId), 0);
  assert.equal(manager.getLeaseSuperChatSnapshot(id), null);
  assert.equal(manager.leaseGenerationById.get(id), first.danmakuLeaseGeneration);
  const reconnect = await connect(pad, {
    restoreSlots: [{ slotIndex: 0, playRef: { kind: 'room', platform: 'bilibili', roomId: '100' } }],
  });
  const { stream } = await reconnect.waitFor(frame => frame.type === 'PAD_SLOT_STREAM');
  assert.equal(stream.danmakuLeaseGeneration, first.danmakuLeaseGeneration + 1);
  reconnect.close(1006);
  t.mock.timers.tick(50);
  server.revokeDevice(pad.deviceId);
  assert.equal(manager.leaseGenerationById.has(id), false);
});

test('同一规范房间的 SC 向两个投递房间各投影一次，空别名升级只通知改变的槽位', { timeout: 4000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  const { manager, desktop } = createManager(t);
  const { server, pair, connect } = castFixture(t, manager);
  const pad = await pair();
  const ws = await connect(pad);
  await open(ws, 0, '12345', 'huya');
  await open(ws, 1, 'alias', 'huya');
  await manager.startSlot(2, 'huya', '12345');
  const tv = await pair('tv');
  const tvWs = new Socket();
  const tvDevice = server.pairedDevices.get(tv.deviceId);
  tvDevice.connected = true;
  tvDevice.wsClients.add(tvWs);
  server.currentStream = { status: 'live', platform: 'huya', roomId: 'alias' };
  await manager.acquireLease({
    leaseId: `tv:${tv.deviceId}`, kind: 'cast', receiverId: tv.deviceId, slotIndex: 0,
  }, 'huya', 'alias');
  const canonical = manager.rooms.get('huya:12345');
  const alias = manager.rooms.get('huya:alias');
  addSc(manager, canonical, [sc('已有 SC')]);
  t.mock.timers.tick(120);
  const before = ws.ofType('PAD_SUPERCHAT_EVENT').length;
  const revision = manager.getLeaseSuperChatSnapshot(leaseId(pad.deviceId, 0)).revision;
  manager.getOrCreateSuperChatStore('huya:alias', 'huya');
  manager.bindCanonicalRoomKey(alias, 'huya', '12345');
  t.mock.timers.tick(80);
  const resyncs = ws.ofType('PAD_SUPERCHAT_EVENT').slice(before);
  assert.deepEqual(resyncs.map(frame => [frame.slotIndex, frame.event.resyncRequired, frame.event.revision]),
    [[1, true, revision]]);
  assert.equal(manager.getLeaseSuperChatSnapshot(leaseId(pad.deviceId, 0)).revision, revision);

  const projected = sc('两个房间各一次');
  addSc(manager, canonical, [projected]);
  addSc(manager, alias, [projected]);
  t.mock.timers.tick(120);
  const frames = ws.ofType('PAD_DANMAKU_BATCH').filter(frame =>
    frame.batch.some(message => message.superChat?.id === projected.id));
  assert.deepEqual(frames.map(frame => [frame.slotIndex, frame.deliveryRoomKey, frame.batch.length]),
    [[0, 'huya:12345', 1], [1, 'huya:alias', 1]]);
  assert.equal(desktop.batches.at(-1)[0].superChat.id, projected.id);
  assert.deepEqual(tvWs.latest('TV_DANMAKU_BATCH').batch.map(message => message.text),
    ['[SC ¥50] 两个房间各一次']);
});

test('Pad 切房或关槽先收到旧代次终止状态，恢复和接管欢迎包之后重放最新状态', { timeout: 4000 }, async t => {
  const { manager } = createManager(t);
  const { pair, connect } = castFixture(t, manager);
  const pad = await pair();
  const ws = await connect(pad);
  const first = await open(ws, 0, '100');
  const second = await open(ws, 0, '101');
  const disconnected = frame => frame.type === 'PAD_DANMAKU_STATUS' && frame.status.state === 'disconnected';
  const firstEnd = ws.frames.findIndex(disconnected);
  const secondBinding = ws.frames.findIndex(frame => frame.type === 'PAD_SLOT_STREAM' && frame.stream.roomId === '101');
  assert.ok(firstEnd > 0 && firstEnd < secondBinding);
  assert.equal(ws.frames[firstEnd].leaseGeneration, first.danmakuLeaseGeneration);
  assert.equal(ws.frames[firstEnd].deliveryRoomKey, 'bilibili:100');

  const controllerToken = ws.latest('PAD_WELCOME').controllerToken;
  ws.close(1006);
  manager.notifyRoomStatus(manager.rooms.get('bilibili:101'), 'reconnecting', '离线期间更新');
  const resumed = await connect(pad, { mode: 'resume', controllerToken });
  const latest = resumed.latest('PAD_DANMAKU_STATUS');
  assert.equal(latest.leaseGeneration, second.danmakuLeaseGeneration);
  assert.equal(latest.status.state, 'reconnecting');
  assert.equal(latest.status.message, '离线期间更新');
  assert.equal(resumed.frames[0].type, 'PAD_WELCOME');

  const takeover = await connect(pad, { mode: 'takeover' });
  assert.equal(takeover.frames[0].type, 'PAD_WELCOME');
  assert.deepEqual(takeover.latest('PAD_DANMAKU_STATUS'), latest);
  await takeover.command({ type: 'PAD_CLOSE_SLOT', cmdId: 'close-retained', slotIndex: 0 });
  const lastEnd = takeover.frames.findIndex(disconnected);
  assert.ok(lastEnd > 0 && lastEnd < takeover.frames.findIndex(frame => frame.type === 'PAD_SLOT_STREAM'));
  assert.equal(takeover.frames[lastEnd].deliveryRoomKey, 'bilibili:101');
  assert.equal(takeover.frames[lastEnd].leaseGeneration, second.danmakuLeaseGeneration);
});

test('发送由服务端槽位和 epoch 决定，每台 Pad 限流并与桌面共享同平台预算', { timeout: 4000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  const minInterval = 30;
  const { manager } = createManager(t, { getSession: () => ({}), sendMinIntervalMs: minInterval });
  const requests = [];
  const sending = deferred();
  const unblock = deferred();
  let active = 0;
  let maxActive = 0;
  let firstFinished;
  t.mock.method(manager, 'sendBilibiliDanmaku', async (_session, roomId, text) => {
    requests.push({ roomId, text, started: performance.now() });
    maxActive = Math.max(maxActive, ++active);
    try {
      if (text === '桌面发送') {
        sending.resolve();
        await unblock.promise;
        firstFinished = performance.now();
      }
      if (text === '需要登录') return { ok: false, error: '请先登录', needsLogin: true };
      return { ok: true };
    } finally {
      active--;
    }
  });
  const douyu = t.mock.method(manager.douyuSender, 'send', async () => ({ ok: true }));
  const { pair, connect } = castFixture(t, manager);
  const a = await connect(await pair());
  const b = await connect(await pair());
  const c = await connect(await pair());
  const slotA = await open(a, 1, '111');
  const slotB = await open(b, 0, '222');
  const slotC = await open(c, 0, '333', 'douyu');
  const unsupported = await open(a, 2, '321', 'huya');
  const wrong = await a.command(send('wrong', 1, slotA.mediaEpoch + 1));
  assert.match(wrong.error, /变更/);
  assert.match((await a.command(send('empty', 1, slotA.mediaEpoch, { text: ' \r\n ' }))).error, /不能为空/);
  assert.match((await a.command(send('unsupported', 2, unsupported.mediaEpoch))).error, /不支持/);
  assert.deepEqual(requests, []);

  const desktopSend = manager.sendDanmaku('bilibili', '999', '桌面发送');
  await sending.promise;
  const fromA = a.command(send('from-a', 1, slotA.mediaEpoch, {
    platform: 'douyu', roomId: '777', text: ' Pad   弹幕 ',
  }));
  const fromB = b.command(send('from-b', 0, slotB.mediaEpoch, { text: '需要登录' }));
  assert.match((await a.command(send('too-fast', 1, slotA.mediaEpoch))).error, /频繁/);
  t.mock.timers.tick(1199);
  assert.match((await a.command(send('still-too-fast', 1, slotA.mediaEpoch))).error, /频繁/);
  assert.equal((await c.command(send('other-platform', 0, slotC.mediaEpoch))).ok, true);
  assert.equal(douyu.mock.callCount(), 1);
  assert.deepEqual(requests.map(request => request.roomId), ['999']);
  t.mock.timers.tick(1);
  const nextFromA = a.command(send('next-from-a', 1, slotA.mediaEpoch));
  unblock.resolve();
  assert.deepEqual(await desktopSend, { ok: true });
  assert.deepEqual(await fromA, { type: 'PAD_ACK', cmdId: 'from-a', ok: true });
  assert.deepEqual(await fromB, { type: 'PAD_ACK', cmdId: 'from-b', ok: false, error: '请先登录', needsLogin: true });
  assert.equal((await nextFromA).ok, true);
  assert.deepEqual(requests.map(({ roomId, text }) => [roomId, text]), [
    ['999', '桌面发送'], ['111', 'Pad 弹幕'], ['222', '需要登录'], ['111', '测试弹幕'],
  ]);
  assert.equal(maxActive, 1);
  assert.ok(requests[1].started - firstFinished >= minInterval - 1);
  assert.ok(requests[2].started - requests[1].started >= minInterval - 1);
});

test('Pad 在账号预算队列中切房后直接取消，旧 epoch 的请求不会进入平台准备阶段', { timeout: 4000 }, async t => {
  const { manager } = createManager(t, { getSession: () => ({}), sendMinIntervalMs: 0 });
  const started = deferred();
  const hold = deferred();
  const platformSend = t.mock.method(manager, 'sendBilibiliDanmaku', async () => {
    started.resolve();
    await hold.promise;
    return { ok: true };
  });
  const { pair, connect } = castFixture(t, manager);
  const ws = await connect(await pair());
  const slot = await open(ws, 0, '100');
  const desktop = manager.sendDanmaku('bilibili', '200', '桌面占用账号');
  await started.promise;
  const queued = ws.command(send('queued', 0, slot.mediaEpoch));
  await open(ws, 0, '101');
  hold.resolve();
  assert.deepEqual(await desktop, { ok: true });
  assert.deepEqual(await queued, { type: 'PAD_ACK', cmdId: 'queued', ok: false, error: CANCELLED });
  assert.equal(platformSend.mock.callCount(), 1);
});

test('挂起槽位立即取消候发和准备中的弹幕，即使媒体代次仍然相同', { timeout: 4000 }, async t => {
  const { manager } = createManager(t, { getSession: () => ({}), sendMinIntervalMs: 0 });
  const desktopReady = deferred();
  const desktopDone = deferred();
  const inFlight = deferred();
  const platformSend = t.mock.method(manager, 'sendBilibiliDanmaku', async (_session, _room, text, options) => {
    if (text === '桌面占用') {
      desktopReady.resolve();
      await desktopDone.promise;
      return { ok: true };
    }
    const cancelled = once(options.signal, 'abort');
    inFlight.resolve(options);
    await cancelled;
    return { ok: false, error: CANCELLED };
  });
  const { pair, connect } = castFixture(t, manager, { sendMinIntervalMs: 0 });
  const ws = await connect(await pair());
  const initial = await open(ws, 0, '100');
  const playback = (cmdId, mode, epoch) => ws.command({
    type: 'PAD_SET_PLAYBACK_INTENT', cmdId, slotIndex: 0, expectedEpoch: epoch, mode,
  });
  const desktop = manager.sendDanmaku('bilibili', '200', '桌面占用');
  await desktopReady.promise;
  const queued = ws.command(send('suspend-queued', 0, initial.mediaEpoch));
  assert.equal((await playback('suspend-1', 'suspended', initial.mediaEpoch)).ok, true);
  assert.equal(ws.latest('PAD_SLOT_STREAM').stream.mediaEpoch, initial.mediaEpoch);
  desktopDone.resolve();
  assert.deepEqual(await desktop, { ok: true });
  assert.equal((await queued).error, CANCELLED);
  assert.equal(platformSend.mock.callCount(), 1);

  assert.equal((await playback('resume', 'active', initial.mediaEpoch)).ok, true);
  const active = ws.latest('PAD_SLOT_STREAM').stream;
  const sending = ws.command(send('suspend-in-flight', 0, active.mediaEpoch));
  const guard = await inFlight.promise;
  assert.equal(guard.isStillValid(), true);
  assert.equal((await playback('suspend-2', 'suspended', active.mediaEpoch)).ok, true);
  assert.equal(guard.isStillValid(), false);
  assert.equal(guard.signal.aborted, true);
  assert.equal((await sending).error, CANCELLED);
});

test('B 站 WBI 和主 POST 的响应头先到但正文卡住，期限结束后释放账号预算', { timeout: 4000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wbiReading = deferred();
  const postReading = deferred();
  let navCalls = 0;
  let posts = 0;
  let fallbackCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/x/web-interface/nav')) {
      if (++navCalls > 1) throw new Error('没有 WBI');
      return { json: () => { wbiReading.resolve(init.signal); return new Promise(() => {}); } };
    }
    if (url.endsWith('/x/frontend/finger/spi')) return Response.json({});
    fallbackCalls++;
    return Response.json({ code: 0 });
  });
  const liveSession = {
    cookies: { get: async () => [{ name: 'SESSDATA', value: 'session' }, { name: 'bili_jct', value: 'csrf' }] },
    fetch: async (_url, init) => {
      if (init.method !== 'POST') return Response.json({ data: { room_id: 100 } });
      if (++posts === 1) {
        return { json: () => { postReading.resolve(init.signal); return new Promise(() => {}); } };
      }
      return Response.json({ code: 0 });
    },
  };
  const { manager } = createManager(t, { getSession: () => liveSession, sendMinIntervalMs: 0 });
  const first = manager.sendDanmaku('bilibili', '100', '响应正文超时');
  const wbiSignal = await wbiReading.promise;
  assert.equal(wbiSignal.aborted, false);
  t.mock.timers.tick(7000);
  const postSignal = await postReading.promise;
  assert.equal(wbiSignal.aborted, true);
  const next = manager.sendDanmaku('bilibili', '100', '队列后续');
  assert.equal(posts, 1);
  assert.equal(postSignal.aborted, false);
  t.mock.timers.tick(6500);
  assert.deepEqual(await first, { ok: false, error: '弹幕发送结果未确认，请稍后查看' });
  assert.equal(postSignal.aborted, true);
  assert.deepEqual(await next, { ok: true });
  assert.equal(posts, 2);
  assert.equal(fallbackCalls, 0);
});

test('B 站等待 WBI 或主请求失败期间切房，取消旧房 POST 及备用请求', { timeout: 4000 }, async t => {
  const wbiStarted = deferred();
  const wbiReady = deferred();
  const postStarted = deferred();
  const postFailed = deferred();
  const primary = [], fallback = [];
  const json = data => new Response(JSON.stringify(data));
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/x/web-interface/nav')) {
      wbiStarted.resolve();
      await wbiReady.promise;
      return json({ data: { wbi_img: {
        img_url: `https://i.example/${'a'.repeat(32)}.png`,
        sub_url: `https://i.example/${'b'.repeat(32)}.png`,
      } } });
    }
    if (url.endsWith('/x/frontend/finger/spi')) return json({});
    fallback.push([url, init.body.get('roomid'), init.body.get('msg')]);
    return json({ code: 0 });
  });
  const liveSession = {
    cookies: { get: async () => [{ name: 'SESSDATA', value: 'session' }, { name: 'bili_jct', value: 'csrf' }] },
    fetch: async (url, init) => {
      if (init.method !== 'POST') return json({ data: { room_id: new URL(url).searchParams.get('room_id') } });
      primary.push([url, init.body.get('roomid'), init.body.get('msg')]);
      if (primary.length === 1) {
        postStarted.resolve();
        await postFailed.promise;
      }
      throw new Error('连接中断');
    },
  };
  const { manager } = createManager(t, { getSession: () => liveSession, sendMinIntervalMs: 0 });
  const { pair, connect } = castFixture(t, manager, { sendMinIntervalMs: 0 });
  const ws = await connect(await pair());
  const slot = await open(ws, 0, '100');
  const beforeWbi = ws.command(send('before-wbi', 0, slot.mediaEpoch));
  await wbiStarted.promise;
  const switched = await open(ws, 0, '101');
  wbiReady.resolve();
  assert.deepEqual(await beforeWbi, { type: 'PAD_ACK', cmdId: 'before-wbi', ok: false, error: CANCELLED });
  assert.deepEqual(primary, []);
  assert.deepEqual(fallback, []);

  const beforeFallback = ws.command(send('before-fallback', 0, switched.mediaEpoch));
  await postStarted.promise;
  assert.equal(primary[0][1], '101');
  assert.match(primary[0][0], /w_rid=/);
  const latest = await open(ws, 0, '102');
  postFailed.resolve();
  assert.deepEqual(await beforeFallback, { type: 'PAD_ACK', cmdId: 'before-fallback', ok: false, error: CANCELLED });
  assert.deepEqual(fallback, []);
  assert.equal((await ws.command(send('still-valid', 0, latest.mediaEpoch))).ok, true);
  assert.deepEqual(primary.map(([, roomId]) => roomId), ['101', '102']);
  assert.deepEqual(fallback.map(([, roomId]) => roomId), ['102']);
});

test('B 站主 POST 返回截断的 HTTP 200 时不重发，只有获取响应失败才按账号间隔备用提交', { timeout: 4000 }, async t => {
  const posts = [];
  const interval = 25;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (!url.includes('/msg/send')) throw new Error('WBI 不可用');
    posts.push({ via: 'fallback', text: init.body.get('msg'), time: performance.now() });
    return Response.json({ code: 0 });
  });
  const liveSession = {
    cookies: { get: async () => [{ name: 'SESSDATA', value: 'session' }, { name: 'bili_jct', value: 'csrf' }] },
    fetch: async (_url, init) => {
      if (init.method !== 'POST') return Response.json({ data: { room_id: 100 } });
      const text = init.body.get('msg');
      posts.push({ via: 'primary', text, time: performance.now() });
      if (text === '截断正文') return new Response('{"code":', { status: 200 });
      throw new Error('获取响应前断开');
    },
  };
  const { manager } = createManager(t, { getSession: () => liveSession, sendMinIntervalMs: interval });
  assert.deepEqual(await manager.sendDanmaku('bilibili', '100', '截断正文'),
    { ok: false, error: '弹幕发送结果未确认，请稍后查看' });
  assert.deepEqual(await manager.sendDanmaku('bilibili', '100', '获取响应失败'), { ok: true });
  assert.deepEqual(posts.map(({ via, text }) => [via, text]), [
    ['primary', '截断正文'], ['primary', '获取响应失败'], ['fallback', '获取响应失败'],
  ]);
  assert.ok(posts[2].time - posts[1].time >= interval - 1);
});

test('B 站备用 POST 的响应正文卡住也会中止并释放平台账号预算', { timeout: 4000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reading = deferred();
  const submittedTexts = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (!url.includes('/msg/send')) throw new Error('WBI 不可用');
    const text = init.body.get('msg');
    submittedTexts.push(text);
    if (text === '备用正文超时') {
      return { json: () => { reading.resolve(init.signal); return new Promise(() => {}); } };
    }
    return Response.json({ code: 0 });
  });
  const liveSession = {
    cookies: { get: async () => [{ name: 'SESSDATA', value: 'session' }, { name: 'bili_jct', value: 'csrf' }] },
    fetch: async (_url, init) => {
      if (init.method !== 'POST') return Response.json({ data: { room_id: 100 } });
      throw new Error('获取响应前断开');
    },
  };
  const { manager } = createManager(t, { getSession: () => liveSession, sendMinIntervalMs: 0 });
  const first = manager.sendDanmaku('bilibili', '100', '备用正文超时');
  const signal = await reading.promise;
  const next = manager.sendDanmaku('bilibili', '100', '预算释放后提交');
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(6500);
  assert.deepEqual(await first, { ok: false, error: '弹幕发送结果未确认，请稍后查看' });
  assert.equal(signal.aborted, true);
  assert.deepEqual(await next, { ok: true });
  assert.deepEqual(submittedTexts, ['备用正文超时', '预算释放后提交']);
});

function douyuPacket(body) {
  const data = Buffer.from(body + '\0');
  const header = Buffer.alloc(12);
  header.writeUInt32LE(data.length + 8, 0);
  header.writeUInt32LE(data.length + 8, 4);
  header.writeUInt16LE(689, 8);
  return { opcode: 2, payloadData: Buffer.concat([header, data]).toString('base64') };
}

function mockDouyuWindows(t, { composerReady = () => true, beforeExecute, afterExecute } = {}) {
  const clicks = [], windows = [];
  makeWindow.current = () => {
    let destroyed = false;
    const navigations = [];
    const debuggerClient = Object.assign(new EventEmitter(), { attach() {}, async sendCommand() {} });
    const win = {
      polls: 0,
      evaluated: 0,
      navigations,
      isDestroyed: () => destroyed,
      destroy() { destroyed = true; },
      async loadURL(url) { navigations.push(url); },
      webContents: Object.assign(new EventEmitter(), {
        debugger: debuggerClient,
        setAudioMuted() {},
        setWindowOpenHandler() {},
        async executeJavaScript(script) {
          win.polls++;
          await beforeExecute?.(win, script);
          if (destroyed) throw new Error('网页执行上下文已销毁');
          win.evaluated++;
          const input = {
            dataset: {}, isContentEditable: true, focus() {}, dispatchEvent() {},
            get innerText() { return this.textContent; },
            getAttribute() { return '50'; },
            getClientRects() { return [{}]; },
          };
          const button = {
            isConnected: true, matches: () => false, getClientRects: () => [{}],
            click() {
              clicks.push(input.innerText);
              const emit = (method, params) => debuggerClient.emit('message', {}, method, params);
              emit('Network.webSocketCreated', { requestId: 'chat', url: 'wss://wsproxy.douyu.com:6673' });
              emit('Network.webSocketFrameSent', {
                requestId: 'chat', response: douyuPacket(`type@=chatmessage/sender@=456/content@=${input.innerText}/`),
              });
              emit('Network.webSocketFrameReceived', { requestId: 'chat', response: douyuPacket('type@=chatres/res@=0/') });
            },
          };
          const status = runInNewContext(script, {
            window: { room_id: '2288' },
            location: { origin: 'https://www.douyu.com' },
            document: {
              querySelector: () => composerReady()
                ? { querySelector: selector => selector === '.ChatSend-txt' ? input : button }
                : null,
            },
            HTMLTextAreaElement: class {},
            InputEvent: class {},
          });
          afterExecute?.(status);
          return status;
        },
      }),
    };
    windows.push(win);
    return win;
  };
  t.after(() => { makeWindow.current = undefined; });
  return { clicks, windows };
}

test('斗鱼等待聊天控件时发生主控接管，旧请求停止轮询且不会点击，新主控可以发送', { timeout: 4000 }, async t => {
  const firstPoll = deferred();
  const oldResult = deferred();
  let composerReady = false;
  const { clicks, windows } = mockDouyuWindows(t, {
    composerReady: () => composerReady,
    afterExecute: firstPoll.resolve,
  });
  t.mock.method(streamExtractor, 'resolveDouyuRealRid', async () => ({ rid: '2288' }));
  const { manager } = createManager(t, {
    getSession: () => ({ cookies: { get: async () => [{ name: 'acf_auth', value: 'session' }] } }),
    sendMinIntervalMs: 0,
  });
  const realSend = manager.sendDanmaku.bind(manager);
  t.mock.method(manager, 'sendDanmaku', async (...args) => {
    const result = await realSend(...args);
    if (args[2] === '旧主控') oldResult.resolve(result);
    return result;
  });
  const { pair, connect } = castFixture(t, manager, { sendMinIntervalMs: 0 });
  const pad = await pair();
  const old = await connect(pad);
  const slot = await open(old, 0, '2288', 'douyu');
  old.dispatch(send('old', 0, slot.mediaEpoch, { text: '旧主控' }));
  assert.equal(await firstPoll.promise, 'missing');
  const next = await connect(pad, { mode: 'takeover' });
  assert.equal(old.code, 4002);
  assert.equal(next.latest('PAD_WELCOME').slots[0].mediaEpoch, slot.mediaEpoch);
  composerReady = true;
  assert.deepEqual(await oldResult.promise, { ok: false, error: CANCELLED });
  await tick();
  assert.deepEqual(windows[0].navigations, ['about:blank', 'https://www.douyu.com/2288']);
  assert.equal(windows[0].polls, 1);
  assert.equal(windows[0].isDestroyed(), true);
  assert.equal(old.ofType('PAD_ACK').some(frame => frame.cmdId === 'old'), false);
  assert.equal(next.ofType('PAD_ACK').some(frame => frame.cmdId === 'old'), false);
  old.dispatch(send('displaced', 0, slot.mediaEpoch, { text: '已接管的窗口' }));
  assert.deepEqual(clicks, []);
  assert.deepEqual(await next.command(send('new', 0, slot.mediaEpoch, { text: '新主控' })),
    { type: 'PAD_ACK', cmdId: 'new', ok: true });
  assert.deepEqual(clicks, ['新主控']);
  assert.equal(windows.length, 2);
});

test('斗鱼提交脚本派发后、执行前发生接管，立即销毁旧页面并阻止提交点击', { timeout: 4000 }, async t => {
  const dispatched = deferred();
  const execute = deferred();
  const cancelled = deferred();
  const { clicks, windows } = mockDouyuWindows(t, {
    async beforeExecute(win, script) {
      if (windows[0] !== win || !script.endsWith(', true)')) return;
      dispatched.resolve();
      await execute.promise;
    },
  });
  t.mock.method(streamExtractor, 'resolveDouyuRealRid', async () => ({ rid: '2288' }));
  const { manager } = createManager(t, {
    getSession: () => ({ cookies: { get: async () => [{ name: 'acf_auth', value: 'session' }] } }),
    sendMinIntervalMs: 0,
  });
  const realSend = manager.sendDanmaku.bind(manager);
  t.mock.method(manager, 'sendDanmaku', async (...args) => {
    const result = await realSend(...args);
    if (args[2] === '已派发的旧请求') cancelled.resolve(result);
    return result;
  });
  const { pair, connect } = castFixture(t, manager, { sendMinIntervalMs: 0 });
  const pad = await pair();
  const old = await connect(pad);
  const slot = await open(old, 0, '2288', 'douyu');
  old.dispatch(send('queued-script', 0, slot.mediaEpoch, { text: '已派发的旧请求' }));
  await dispatched.promise;
  assert.equal(windows[0].polls, 2);
  assert.equal(windows[0].evaluated, 1);
  assert.deepEqual(clicks, []);
  const next = await connect(pad, { mode: 'takeover' });
  assert.equal(windows[0].isDestroyed(), true);
  assert.deepEqual(await cancelled.promise, { ok: false, error: CANCELLED });
  execute.resolve();
  await tick();
  assert.equal(windows[0].evaluated, 1);
  assert.deepEqual(clicks, []);
  assert.ok(!old.ofType('PAD_ACK').some(frame => frame.cmdId === 'queued-script'));
  assert.equal((await next.command(send('after-takeover', 0, slot.mediaEpoch, { text: '接管后发送' }))).ok, true);
  assert.deepEqual(clicks, ['接管后发送']);
});

test('斗鱼房号解析的正文和整体准备都有截止时间，超时后同账号能继续发送', { timeout: 4000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reading = deferred();
  const stuckResolver = deferred();
  const actualResolve = streamExtractor.resolveDouyuRealRid;
  t.mock.method(streamExtractor, 'resolveDouyuRealRid', (room, options) => {
    if (room !== 'stuck') return actualResolve(room, options);
    stuckResolver.resolve(options.signal);
    return new Promise(() => {});
  });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === 'https://www.douyu.com/betard/hung') {
      return { text: () => { reading.resolve(init.signal); return new Promise(() => {}); } };
    }
    if (url === 'https://m.douyu.com/hung') return new Response('');
    if (url === 'https://www.douyu.com/betard/2288') {
      return Response.json({ room: { room_id: 2288 } });
    }
    assert.fail(`未预期的请求 ${url}`);
  });
  const { clicks } = mockDouyuWindows(t);
  const { manager } = createManager(t, {
    getSession: () => ({ cookies: { get: async () => [{ name: 'acf_auth', value: 'session' }] } }),
    sendMinIntervalMs: 0,
  });
  const first = manager.sendDanmaku('douyu', 'hung', '正文超时');
  const signal = await reading.promise;
  const second = manager.sendDanmaku('douyu', 'stuck', '解析整体超时');
  const third = manager.sendDanmaku('douyu', '2288', '同账号继续发送');
  t.mock.timers.tick(5500);
  assert.match((await first).error, /无法确认斗鱼房间号/);
  assert.equal(signal.aborted, true);
  const resolveSignal = await stuckResolver.promise;
  t.mock.timers.tick(18_000);
  assert.equal((await second).ok, false);
  assert.equal(resolveSignal.aborted, true);
  assert.deepEqual(await third, { ok: true });
  assert.deepEqual(clicks, ['同账号继续发送']);
});

function registerDesktopSendHandlers(manager) {
  // 执行真实 IPC 和窗口事件注册，同时避免启动 Electron 或读写桌面状态。
  const file = path.join(__dirname, '../src/main/main.ts');
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext, true);
  const declarations = source.statements.filter(statement =>
    (ts.isVariableStatement(statement) && statement.declarationList.declarations.some(declaration =>
      ['mainFrameNavGeneration', 'mainFrameSendValidity'].includes(declaration.name.getText(source)))) ||
    (ts.isFunctionDeclaration(statement) && statement.name?.text === 'invalidateMainFrameSends'));
  const handlers = [];
  const visit = node => {
    if (ts.isCallExpression(node) && node.arguments.length && ts.isStringLiteral(node.arguments[0])) {
      const receiver = node.expression.getText(source);
      const event = node.arguments[0].text;
      if ((receiver === 'mainWindow.webContents.on' && ['did-start-navigation', 'render-process-gone'].includes(event)) ||
          (receiver === 'ipcMain.handle' && event === 'livehub:send-danmaku')) handlers.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.equal(handlers.length, 3);
  const code = [...declarations, ...handlers].map(node => node.getText(source)).join('\n');
  const { outputText } = ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  });
  const webContents = Object.assign(new EventEmitter(), { mainFrame: {} });
  const ipcMain = new Map();
  runInNewContext(outputText, {
    AbortController, mainWindow: { webContents }, isQuitting: false, danmakuManager: manager,
    ipcMain: { handle: (channel, handler) => ipcMain.set(channel, handler) },
    mainWatchStatsTracker: { clearInactiveSlotsFrom() {} },
  });
  return {
    webContents,
    send(text) {
      return ipcMain.get('livehub:send-danmaku')(
        { sender: webContents, senderFrame: webContents.mainFrame }, 'bilibili', '100', text
      );
    },
  };
}

test('桌面主框架跨文档导航或进程退出取消旧页面候发，同文档与子框架导航保留发送', { timeout: 4000 }, async t => {
  const { manager } = createManager(t, { getSession: () => ({}), sendMinIntervalMs: 0 });
  const { webContents, send: sendDesktop } = registerDesktopSendHandlers(manager);
  const schedule = [];
  const actualSend = manager.sendDanmaku.bind(manager);
  t.mock.method(manager, 'sendDanmaku', (...args) => {
    schedule.push(args[3]);
    return actualSend(...args);
  });
  const platformAttempts = [];
  let blocker;
  t.mock.method(manager, 'sendBilibiliDanmaku', async (_session, _room, text) => {
    platformAttempts.push(text);
    if (text === '占用预算') {
      blocker.started.resolve();
      await blocker.finish.promise;
    }
    return { ok: true };
  });
  for (const [disruption, cancels] of [
    [() => webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }), true],
    [() => webContents.emit('render-process-gone'), true],
    [() => webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true }), false],
    [() => webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false }), false],
  ]) {
    blocker = { started: deferred(), finish: deferred() };
    const occupied = sendDesktop('占用预算');
    await blocker.started.promise;
    const pending = sendDesktop('同页面候发');
    const guard = schedule.at(-1);
    assert.equal(guard.isStillValid(), true);
    disruption();
    assert.equal(guard.isStillValid(), !cancels);
    assert.equal(guard.signal.aborted, cancels);
    blocker.finish.resolve();
    assert.equal((await occupied).ok, true);
    assert.deepEqual(await pending, cancels ? { ok: false, error: CANCELLED } : { ok: true });
  }
  assert.equal(platformAttempts.filter(text => text === '同页面候发').length, 2);
});
