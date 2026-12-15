const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { PassThrough, Readable, Writable } = require('node:stream');
const { setImmediate: tick } = require('node:timers/promises');
const WebSocket = require('ws');
const { CastServer, parseCastRole } = require('../dist-electron/main/cast-server.js');
const { CastStreamProxy } = require('../dist-electron/main/cast-stream-proxy.js');
const { PadSessionController } = require('../dist-electron/main/pad-session.js');
const { VersionedStateAuthority } = require('../dist-electron/shared/cast-command.js');
const { applyAuthoritativeLibraryOperation } = require('../dist-electron/main/library-operation.js');
const { cleanupStreamExtractor, enrichXiaohongshuRoomMeta, resolveDirectStream } = require('../dist-electron/main/stream-extractor.js');
const { LiveStatusCoordinator } = require('../dist-electron/main/live-status-coordinator.js');

const roomId = '12345678901234';
const privateUrl = `https://www.xiaohongshu.com/livestream/${roomId}?xsec_token=SECRET`;
const channel = {
  id: 'fav', platform: 'xiaohongshu', roomId, url: privateUrl, hostId: 'SECRET',
  name: '收藏', group: '音乐', createdAt: 1,
};
const state = () => ({
  channels: [channel], settings: {
    customGroups: ['音乐', privateUrl], hiddenDefaultGroups: ['游戏'],
    panes: [{ slotIndex: 0, platform: 'huya', url: 'https://www.huya.com/123' }],
  },
});
const library = s => ({
  channels: s.channels, libraryRevision: 2, revision: 2,
  customGroups: s.settings.customGroups, hiddenDefaultGroups: s.settings.hiddenDefaultGroups,
});
const codecs = { flvMse: true, hlsJs: true, nativeHls: false, mseHevc: true, mseAv1: true };
const room = (id = '100') => ({ kind: 'room', platform: 'bilibili', roomId: id });
const fav = { kind: 'channel', channelId: channel.id };
const open = (slotIndex, playRef = room()) => ({ type: 'PAD_OPEN_SLOT', slotIndex, playRef, cmdId: 'open' });
const live = req => ({
  platform: req.platform, roomId: req.roomId, ok: true, status: 'live', referer: privateUrl,
  title: privateUrl, hostId: 'SECRET', flvUrl: 'https://cdn.example.org/stream.flv',
  hlsUrl: 'https://cdn.example.org/index.m3u8',
  qualities: [{ id: '80', label: '高清', active: true, url: privateUrl }],
  lines: ['A', 'B', 'C'].map(id => ({ id, label: id, active: id === (req.lineId || 'A') })),
});
const noSecrets = value => assert.doesNotMatch(JSON.stringify(value),
  /SECRET|https?:|xsec_token|"url"|"hostId"|"accountHint"|"cookie"|"uid"/i);

class Socket extends EventEmitter {
  readyState = 1;
  frames = [];
  pings = 0;
  ping() { this.pings++; }
  send(data) { this.frames.push(JSON.parse(data)); }
  close(code) { this.code = code; this.readyState = 3; this.emit('close', code); }
  terminate() { this.close(1006); }
  last(type) { return this.frames.findLast(frame => frame.type === type); }
  get stream() { return this.last('PAD_SLOT_STREAM')?.stream; }
  get welcome() { return this.last('PAD_WELCOME'); }
  get ack() { return this.last('PAD_ACK'); }
}

function fixture(t, options = {}) {
  const saved = state();
  const proxy = new CastStreamProxy();
  const requests = [], hooks = [];
  const controller = new PadSessionController({
    streamProxy: proxy, getPersistedState: () => saved,
    getLiveStatuses: () => ({ fav: { status: 'live', title: privateUrl, hostId: 'SECRET', checkedAt: 9 } }),
    getAuthSummary: async () => ({ bilibili: { loggedIn: true, accountHint: 'SECRET', revision: 5, uid: 1 } }),
    resolveStream: async req => { requests.push(req); return live(req); },
    acquireDanmaku: (...args) => hooks.push(['+', ...args]),
    releaseDanmaku: (...args) => hooks.push(['-', ...args]),
    ...options,
  });
  t.after(() => controller.shutdown());
  const connect = async (id = 'pad1', hello = {}) => {
    const ws = new Socket();
    const session = controller.attach(id, ws);
    ws.on('close', session.close);
    ws.command = session.message;
    await ws.command({ type: 'PAD_HELLO', mode: 'connect', codecs, ...hello });
    return ws;
  };
  return { saved, controller, connect, proxy, requests, hooks };
}

// 用流模拟请求和响应，保留真实路径解析、鉴权、清单改写、管道与票据生命周期。
async function exchange(handler, url, method = 'GET', headers = {}, body) {
  const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
    url, method, headers, socket: { remoteAddress: '127.0.0.1' },
  });
  const chunks = [];
  const res = new Writable({ write(data, _enc, done) { chunks.push(data); done(); } });
  res.writeHead = (status, headers = {}) => { res.status = status; res.headers = headers; };
  const finished = once(res, 'finish');
  await handler(req, res);
  await finished;
  const text = Buffer.concat(chunks).toString();
  return {
    status: res.status, headers: res.headers, text,
    cookie: res.headers['Set-Cookie']?.split(';')[0],
    data: text.startsWith('{') ? JSON.parse(text) : undefined,
  };
}

function mockMedia(proxy) {
  proxy.openUpstreamWithRedirects = async url => ({
    finalUrl: url,
    upstreamRes: Object.assign(Readable.from([Buffer.from(url.endsWith('m3u8')
      ? '#EXTM3U\n#EXTINF:2,\nseg.ts\n' : 'media')]), { statusCode: 200, headers: {} }),
  });
}

test('多 Cookie 按根票和子票归属鉴权，回滚只撤指定根票及其子票', async () => {
  const proxy = new CastStreamProxy();
  assert.equal(proxy.maxConcurrentPerReceiver, 12);
  mockMedia(proxy);
  const issue = (receiverId, slotIndex) => proxy.registerRootTicketWithId({
    kind: 'hls-manifest', receiverId, slotIndex, epoch: 1, targetUrl: 'https://cdn.example.org/live.m3u8',
  });
  const first = issue('pad', 0), sibling = issue('pad', 1), tv = issue('tv', 0), other = issue('other', 0);
  const dual = new Set(['tv', 'pad']);
  const fetchMedia = (url, ids = dual) => exchange((req, res) => proxy.handleMediaRequest(req, res, ids), url);
  const manifest = await fetchMedia(first.proxyUrl);
  assert.equal(manifest.status, 200);
  const child = manifest.text.match(/\/cast\/media\/[\w-]+\.seg/)[0];
  assert.equal((await fetchMedia(child)).text, 'media');
  assert.equal((await fetchMedia(child, new Set(['other', 'tv']))).status, 403);
  assert.equal((await fetchMedia(first.proxyUrl, 'tv')).status, 403);
  assert.equal((await fetchMedia(tv.proxyUrl, new Set(['pad']))).status, 403);
  assert.equal((await fetchMedia(other.proxyUrl)).status, 403);
  assert.equal((await fetchMedia(first.proxyUrl, new Set())).status, 401);
  assert.equal((await fetchMedia('/cast/media/bad')).status, 404);
  proxy.revokeRootTickets([first.ticketId, first.ticketId]);
  assert.equal((await fetchMedia(first.proxyUrl)).status, 410);
  assert.equal((await fetchMedia(child)).status, 410);
  assert.equal((await fetchMedia(sibling.proxyUrl, 'pad')).status, 200);
  assert.equal((await fetchMedia(tv.proxyUrl)).status, 200);
  proxy.revokeAll();
});

test('三槽独立切清晰度、切线路、循环容灾、收发弹幕与休眠换票', async t => {
  const { connect, requests, hooks, proxy, controller } = fixture(t);
  const ws = await connect();
  await Promise.all([0, 1, 2].map(i => ws.command(open(i, room(String(i + 1))))));
  assert.equal(controller.activeSlotCount('pad1'), 3);
  assert.equal(proxy.getTicketCountForTest(), 6);
  assert.equal(hooks.length, 3);
  assert.ok(requests.every(r => r.transportPolicy === 'restricted' && r.enforcePublicStreamProbe));
  const cmd = (type, expectedEpoch, extra = {}) => ws.command({ type, slotIndex: 1, expectedEpoch, ...extra });
  await cmd('PAD_SELECT_QUALITY', 1, { qualityId: '80', cmdId: 'q' });
  await cmd('PAD_SELECT_LINE', 2, { lineId: 'C', cmdId: 'l' });
  assert.equal(requests.at(-1).qualityId, '80');
  assert.equal(requests.at(-1).lineId, 'C');
  await cmd('PAD_RECONNECT_SLOT', 3, { reason: 'timeout' });
  assert.equal(requests.at(-1).lineId, 'A');
  await cmd('PAD_RECONNECT_SLOT', 4, { reason: 'hevc-decode-error' });
  assert.equal(requests.at(-1).supportedCodecs.hevcFlv, false);
  await cmd('PAD_RECONNECT_SLOT', 5, { reason: 'prefer-hls' });
  assert.equal(ws.stream.container, 'hls');
  assert.equal(ws.stream.flvProxyUrl, undefined);
  await cmd('PAD_SEND_DANMAKU', 6, { cmdId: 'dm' });
  assert.deepEqual(ws.ack, { type: 'PAD_ACK', cmdId: 'dm', ok: false, error: '弹幕发送通道待 Wave 3 启用' });
  await cmd('PAD_SEND_DANMAKU', 1);
  assert.match(ws.ack.error, /变更/);
  const old = ws.stream.hlsProxyUrl;
  await cmd('PAD_SET_PLAYBACK_INTENT', 6, { mode: 'suspended' });
  assert.equal(ws.stream.hlsProxyUrl, undefined);
  assert.equal(ws.stream.playbackIntent, 'suspended');
  assert.equal(proxy.getTicketCountForTest(), 4);
  await cmd('PAD_SEND_DANMAKU', 6);
  assert.match(ws.ack.error, /暂停/);
  await cmd('PAD_SET_PLAYBACK_INTENT', 6, { mode: 'active' });
  assert.equal(ws.stream.mediaEpoch, 7);
  assert.ok(ws.stream.hlsProxyUrl && ws.stream.hlsProxyUrl !== old);
  assert.equal(hooks.length, 3);
  await cmd('PAD_SET_DANMAKU', 6, { enabled: false });
  assert.equal(ws.ack.ok, false);
  await cmd('PAD_SET_DANMAKU', undefined, { enabled: false });
  assert.deepEqual(hooks.at(-1), ['-', 'pad1', 1]);
  await cmd('PAD_CLOSE_SLOT', undefined);
  assert.equal(ws.stream.status, 'idle');
  assert.equal(proxy.getTicketCountForTest(), 4);
  const next = await connect();
  assert.deepEqual(next.welcome.slots.map(s => s.roomId), ['1', null, '3']);
  assert.deepEqual(next.welcome.slots.map(s => s.mediaEpoch), [1, 8, 1]);
});

test('单主控原子接管、旧令牌与重复握手无效，断网恢复只接受宽限期内的当前令牌', async t => {
  const { connect, requests, proxy } = fixture(t);
  const a = await connect('p', { restoreSlots: [open(2)] });
  assert.equal(a.stream.roomId, '100');
  const b = await connect('p', { restoreSlots: [open(2, room('999'))] });
  assert.equal(b.welcome.slots[2].roomId, '100');
  assert.equal(requests.length, 1);
  assert.equal(a.code, 4002);
  assert.equal(a.last('PAD_TAKEN_OVER').reason, 'replaced-by-new-tab');
  const c = await connect('p', { mode: 'takeover' });
  assert.equal(b.code, 4002);
  assert.notEqual(c.welcome.controllerToken, b.welcome.controllerToken);
  await a.command(open(0));
  await b.command({ type: 'PAD_HELLO', mode: 'connect' });
  const resume = controllerToken => connect('p', { mode: 'resume', controllerToken });
  const rejected = await resume(a.welcome.controllerToken);
  assert.equal(rejected.last('PAD_TAKEN_OVER').reason, 'session-replaced');
  assert.equal(rejected.code, 4002);
  assert.equal((await resume(c.welcome.controllerToken)).code, 4002);
  assert.equal(c.code, undefined);
  c.close(1006);
  assert.equal((await resume(b.welcome.controllerToken)).code, 4002);
  const resumed = await resume(c.welcome.controllerToken);
  assert.deepEqual(resumed.welcome.slots, c.welcome.slots);
  assert.equal(requests.length, 1);
  assert.equal(proxy.getTicketCountForTest(), 2);
});

test('冷恢复拒绝重复、越界和非整数槽位，合法三槽同时恢复', async t => {
  const { connect, requests } = fixture(t);
  for (const indexes of [[1, 1], [0, 1, 2, 0], [3], [-1], [1.5], ['0']]) {
    const ws = await connect('p', { restoreSlots: indexes.map(i => open(i)) });
    assert.equal(ws.code, 4000);
  }
  const ws = await connect('p', { restoreSlots: [0, 1, 2].map(i => open(i)) });
  assert.equal(requests.length, 3);
  for (const playRef of [{ kind: 'room', platform: 'web', roomId: 'a' }, room('home'),
    room(privateUrl), { kind: 'room', platform: 'huya', roomId: 'HOME' }, { kind: 'channel', channelId: 'deleted' }]) {
    await ws.command(open(0, playRef));
    assert.equal(ws.ack.ok, false);
  }
  assert.equal(requests.length, 3);
});

test('心跳收到 pong 保留会话，失联触发宽限清理并拒绝过期令牌', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 5000 });
  const { connect, hooks, proxy, controller } = fixture(t, { pingIntervalMs: 100, disconnectGraceMs: 50 });
  const ws = await connect();
  await ws.command(open(2));
  t.mock.timers.tick(100);
  ws.emit('pong');
  t.mock.timers.tick(100);
  assert.equal(ws.pings, 2);
  t.mock.timers.tick(100);
  assert.equal(ws.code, 1006);
  t.mock.timers.tick(49);
  assert.equal(proxy.getTicketCountForTest(), 2);
  t.mock.timers.tick(1);
  assert.equal(proxy.getTicketCountForTest(), 0);
  assert.equal(controller.activeSlotCount('pad1'), 0);
  assert.deepEqual(hooks.at(-1), ['-', 'pad1', 2]);
  const stale = await connect('pad1', { mode: 'resume', controllerToken: ws.welcome.controllerToken });
  assert.equal(stale.code, 4002);
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('慢解析跨关槽、新开槽、换主控、撤销设备和服务重启时无法提交', async t => {
  for (const invalidate of ['close', 'open', 'takeover', 'revoke', 'shutdown', 'delete', 'change-target']) {
    await t.test(invalidate, async t => {
      const ready = deferred(), pending = deferred();
      const { connect, saved, controller, proxy, hooks } = fixture(t, {
        resolveStream: async req => {
          if (req.roomId === '200' || req.roomId === roomId) {
            ready.resolve();
            await pending.promise;
          }
          return live(req);
        },
      });
      const old = await connect();
      const resolving = old.command(open(0, ['delete', 'change-target'].includes(invalidate) ? fav : room('200')));
      await ready.promise;
      let active = old;
      if (invalidate === 'close') await old.command({ type: 'PAD_CLOSE_SLOT', slotIndex: 0 });
      if (invalidate === 'open') await old.command(open(0, room('300')));
      if (invalidate === 'takeover') active = await connect('pad1', { mode: 'takeover' });
      if (invalidate === 'revoke' || invalidate === 'shutdown') {
        if (invalidate === 'revoke') controller.revokeDevice('pad1');
        else controller.shutdown();
        active = await connect();
      }
      if (invalidate === 'delete') {
        saved.channels = [];
        controller.notifyLibrarySynced(library(saved));
      }
      if (invalidate === 'change-target') {
        saved.channels = [{ ...channel, url: privateUrl.replace('SECRET', 'ROTATED') }];
        controller.notifyLibrarySynced(library(saved));
      }
      const before = active.frames.filter(frame => frame.type === 'PAD_SLOT_STREAM').length;
      pending.resolve();
      await resolving;
      assert.equal(active.frames.filter(frame => frame.type === 'PAD_SLOT_STREAM').length, before);
      assert.equal(proxy.getTicketCountForTest(), invalidate === 'open' ? 2 : 0);
      assert.equal(hooks.length, invalidate === 'open' ? 1 : 0);
      assert.equal(controller.activeSlotCount('pad1'), invalidate === 'open' ? 1 : 0);
      if (invalidate === 'delete' || invalidate === 'change-target') assert.match(old.ack.error, /目标已变更/);
    });
  }
});

test('每台 Pad 最多三次在途抓流，全局最多六次，预算在晚到结果结束后归还', async t => {
  const gate = deferred();
  let resolves = 0;
  const { connect, controller, proxy } = fixture(t, { resolveStream: async req => {
    resolves++;
    await gate.promise;
    return live(req);
  } });
  const a = await connect('a'), b = await connect('b'), c = await connect('c');
  const tasks = [0, 1, 2].map(i => a.command(open(i)));
  await a.command(open(0, room('123')));
  assert.match(a.ack.error, /过多/);
  tasks.push(...[0, 1, 2].map(i => b.command(open(i))));
  controller.revokeDevice('a');
  await c.command(open(0));
  assert.match(c.ack.error, /过多/);
  assert.equal(resolves, 6);
  gate.resolve();
  await Promise.all(tasks);
  assert.equal(proxy.getTicketCountForTest(), 6);
  await c.command(open(0));
  assert.equal(resolves, 7);
  assert.equal(c.stream.status, 'live');
});

test('同一代的降级请求只接受一次，同时校验客户端管线并忽略非布尔能力', async t => {
  const pending = deferred();
  const requests = [];
  const { connect, proxy } = fixture(t, { resolveStream: async req => {
    requests.push(req);
    if (requests.length === 2) await pending.promise;
    return { ...live(req), hlsUrl: req.roomId === '200' ? undefined : live(req).hlsUrl };
  } });
  const a = await connect();
  await a.command(open(0));
  const downgrade = { type: 'PAD_RECONNECT_SLOT', slotIndex: 0, expectedEpoch: 1, reason: 'hevc-decode-error' };
  const resolving = a.command(downgrade);
  await a.command(downgrade);
  assert.match(a.ack.error, /已请求降级/);
  pending.resolve();
  await resolving;
  assert.equal(a.stream.mediaEpoch, 2);
  const b = await connect('native', { codecs: {
    flvMse: 'true', hlsJs: false, nativeHls: true, mseHevc: true, mseAv1: true,
  } });
  await b.command(open(0, room('200')));
  assert.equal(b.stream.status, 'error');
  assert.match(b.stream.error, /不支持 FLV/);
  assert.deepEqual(requests.at(-1).supportedCodecs, { hevcFlv: false, av1Flv: false });
  assert.equal(proxy.getTicketCountForTest(), 2);
  await b.command(open(0));
  assert.equal(b.stream.container, 'hls');
  assert.equal(b.stream.flvProxyUrl, undefined);
});

test('暂时切换失败保留原流和租约，新开槽及离线结果仍提交正常状态', async t => {
  const { connect, proxy, hooks } = fixture(t, { resolveStream: async req => {
    if (req.qualityId === 'throw') throw new Error(privateUrl);
    if (req.qualityId === 'error') return { ...live(req), ok: false, status: 'error', error: privateUrl };
    if (req.qualityId === 'empty') return { ...live(req), flvUrl: undefined, hlsUrl: undefined };
    if (req.qualityId === 'offline') return { ...live(req), ok: false, status: 'offline' };
    return {
      ...live(req), ...(req.roomId === '999' || req.lineId === 'poison' ? { hlsUrl: 'file:///invalid.m3u8' } : {}),
    };
  } });
  mockMedia(proxy);
  const ws = await connect();
  await ws.command(open(0, room('999')));
  assert.equal(ws.stream.status, 'error');
  assert.equal(proxy.getTicketCountForTest(), 0);
  await ws.command(open(0));
  const prior = ws.stream;
  await ws.command(open(1));
  const sibling = ws.stream;
  const hooksBefore = hooks.slice();
  for (const badCommand of [
    ...['throw', 'error', 'empty'].map(qualityId => ({ type: 'PAD_SELECT_QUALITY', qualityId })),
    { type: 'PAD_SELECT_LINE', lineId: 'poison' },
  ]) {
    await ws.command({ ...badCommand, cmdId: 'bad', slotIndex: 0, expectedEpoch: prior.mediaEpoch });
    assert.equal(ws.ack.ok, false);
    noSecrets(ws.ack);
    assert.equal(ws.stream, sibling);
    assert.equal(proxy.getTicketCountForTest(), 4);
    assert.deepEqual(hooks, hooksBefore);
    for (const item of [prior, sibling]) {
      const response = await exchange((req, res) => proxy.handleMediaRequest(req, res, 'pad1'), item.hlsProxyUrl, 'HEAD');
      assert.equal(response.status, 200);
    }
  }
  await ws.command({ type: 'PAD_SELECT_QUALITY', qualityId: 'offline', slotIndex: 0, expectedEpoch: prior.mediaEpoch });
  assert.equal(ws.stream.status, 'offline');
  assert.equal(proxy.getTicketCountForTest(), 2);
  await ws.command(open(1, room('999')));
  assert.equal(ws.stream.status, 'error');
  assert.equal(proxy.getTicketCountForTest(), 0);
});

test('收藏删除只变更安全引用，roomRef 校验归属、规范房号、TTL、容量和清理', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 5000 });
  const { connect, controller, saved, requests, proxy } = fixture(t);
  const a = await connect();
  noSecrets(a.welcome);
  assert.deepEqual(a.welcome.authSummary.bilibili, { loggedIn: true, danmakuReady: false, revision: 5 });
  controller.notifyLiveStatusesUpdated(7);
  noSecrets(a.last('PAD_LIVE_STATUSES'));
  assert.equal(a.last('PAD_LIVE_STATUSES').statusSeq, 7);
  await controller.notifyAuthStatusChanged();
  noSecrets(a.last('PAD_AUTH_SYNC'));
  const refs = [];
  for (let i = 0; i < 17; i++) {
    saved.channels = [channel];
    await a.command(open(0, fav));
    const before = a.stream;
    assert.equal(requests.at(-1).roomUrl, privateUrl);
    saved.channels = [];
    controller.notifyLibrarySynced(library(saved));
    const after = a.stream;
    assert.equal(after.status, 'live');
    assert.equal(after.channelId, undefined);
    assert.equal(after.hlsProxyUrl, before.hlsProxyUrl);
    assert.equal(after.mediaEpoch, before.mediaEpoch);
    assert.match(after.playRef.roomRef, /^[\w-]+$/);
    noSecrets(after);
    noSecrets(a.last('PAD_LIBRARY_SYNC'));
    refs.push(after.playRef);
  }
  const b = await connect('other');
  await b.command(open(0, refs.at(-1)));
  assert.match(b.ack.error, /临时房间已失效/);
  for (const ref of [refs[0], { ...refs.at(-1), roomId: '100000000000' }, { ...refs.at(-1), platform: 'bilibili' }]) {
    await a.command(open(1, ref));
    assert.match(a.ack.error, /临时房间已失效/);
  }
  await a.command(open(1, refs[1]));
  assert.equal(a.stream.status, 'live');
  const before = proxy.getTicketCountForTest();
  assert.equal(before, 4);
  controller.revokeDevice('pad1');
  assert.equal(proxy.getTicketCountForTest(), 0);
  const c = await connect();
  await c.command(open(0, refs[1]));
  assert.match(c.ack.error, /临时房间已失效/);
  saved.channels = [channel];
  await c.command(open(1, fav));
  saved.channels = [];
  controller.notifyLibrarySynced(library(saved));
  const expiring = c.stream.playRef;
  t.mock.timers.tick(2 * 60 * 60 * 1000);
  await c.command(open(0, expiring));
  assert.match(c.ack.error, /临时房间已失效/);
  saved.channels = [channel];
  await c.command(open(2, fav));
  saved.channels = [];
  controller.notifyLibrarySynced(library(saved));
  const latest = c.stream.playRef;
  controller.shutdown();
  assert.equal(proxy.getTicketCountForTest(), 0);
  const d = await connect();
  await d.command(open(0, latest));
  assert.match(d.ack.error, /临时房间已失效/);
});


function castFixture(options = {}) {
  const authority = new VersionedStateAuthority(state());
  const refreshed = [], inputs = [];
  const server = new CastServer({
    distDir: path.join(__dirname, '../dist'),
    getPersistedState: () => authority.getState(),
    applyLibraryOperation: op => applyAuthoritativeLibraryOperation(authority, op,
      snap => server.notifyLibrarySynced(snap), async () => true),
    refreshLiveStatuses: async ids => { refreshed.push(ids); },
    resolveLiveInputRestricted: async (input, platform) => {
      inputs.push([input, platform]);
      if (input === '100' && !platform) return { ok: false, needsPlatform: true };
      if (input === 'home') return { ok: true, platform: 'huya', roomId: 'home' };
      if (input === 'https://example.org/') return { ok: true, platform: 'web', roomId: 'www' };
      return { ok: true, platform: channel.platform, roomId, url: privateUrl, hostId: 'SECRET', suggestedName: '收藏' };
    },
    getAuthSummary: async () => ({ bilibili: { loggedIn: true, accountHint: 'SECRET' } }),
    resolveStream: async req => live(req),
    danmakuManager: { setCastCallbacks() {}, releaseReceiverLeases() {}, async acquireLease() {} },
    watchStatsTracker: { clearExternalLeases() {}, updateExternalLease() {} },
    ...options,
  });
  return { server, authority, refreshed, inputs };
}

function directTransport(t, server, newSocket = () => new Socket()) {
  server.httpServer = { close: done => done() };
  server.bindAddress = '127.0.0.1';
  server.actualPort = 29527;
  server.enabled = true;
  const origin = 'http://127.0.0.1:29527';
  mockMedia(server.streamProxy);
  t.after(() => server.shutdown());
  const request = (url, { body, cookie, headers = {} } = {}) =>
    exchange(server.handleHttpRequest.bind(server), url, body ? 'POST' : 'GET', {
      host: new URL(origin).host, cookie, ...(body ? { origin } : {}), ...headers,
    }, body);
  const connect = async (url, cookie) => {
    const ws = newSocket();
    const socket = Object.assign(new EventEmitter(), {
      write(text) { this.status = Number(text.split(' ')[1]); },
      destroy() { this.emit('close'); },
    });
    server.handleWsUpgrade({ handleUpgrade(_req, _socket, _head, accept) { accept(ws); } },
      { url, headers: { origin, cookie, host: new URL(origin).host } }, socket, Buffer.alloc(0));
    return socket.status ? { status: socket.status } : {
      status: 101, ws, send: async frame => { ws.emit('message', JSON.stringify(frame)); await tick(); },
      frame: async predicate => {
        const frame = ws.frames.findLast(predicate);
        assert.ok(frame, JSON.stringify(ws.frames));
        return frame;
      },
      closed: async () => ws.code,
    };
  };
  return { request, connect, origin };
}

const PAIR = '/cast/api/pair';
const ticketEndpoint = '/cast/api/ws-ticket';
const session = role => `/cast/api/session?role=${role}`;
const wsRole = role => `/cast/ws?role=${role}`;
const padEndpoint = '/cast/api/pad';
const qrToken = server => new URL(server.getStatus().padPairingUrl).hash.slice('#pair='.length);

async function pairCode(request, server, role) {
  const { status, data } = await request(PAIR + '/request', { body: { role } });
  assert.equal(status, 200);
  assert.match(data.code, /^\d{3}-\d{3}$/);
  const proof = { requestId: data.requestId, claimSecret: data.claimSecret };
  assert.equal((await request(PAIR + '/claim', { body: proof })).data.status, 'pending');
  server.respondPairing(proof.requestId, true);
  return () => request(PAIR + '/claim', { body: proof });
}

test('严格三角色解析、四台首连保护与最早离线设备淘汰', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 60_000 });
  for (const invalid of [null, undefined, false, 0, [], {}, '', 'TV', ' pad', 'desktop']) {
    assert.equal(parseCastRole(invalid), null);
  }
  assert.deepEqual(['tv', 'remote', 'pad'].map(parseCastRole), ['tv', 'remote', 'pad']);
  const { server } = castFixture();
  const { request, connect } = directTransport(t, server);
  const tv = await (await pairCode(request, server, 'tv'))();
  const tvId = (await request(session('tv'), { cookie: tv.cookie })).data.deviceId;
  let firstPad, lastPairedAt;
  for (let i = 0; i < 4; i++) {
    const status = server.getStatus();
    assert.match(status.padUrl, /\/pad$/);
    const cookie = (await request(PAIR + '/pad-qr', { body: { pairToken: qrToken(server) } })).cookie;
    const { data } = await request(session('pad'), { cookie });
    if (i === 0) firstPad = data.deviceId;
    lastPairedAt = Date.now();
    t.mock.timers.tick(1);
  }
  const claim = await pairCode(request, server, 'pad');
  assert.equal(server.getStatus().pairedDevices.length, 5);
  t.mock.timers.setTime(89_999);
  assert.equal((await claim()).status, 409);
  assert.ok(lastPairedAt + 30_000 > Date.now());
  t.mock.timers.setTime(90_000);
  assert.equal((await claim()).status, 200);
  assert.ok(!server.getStatus().pairedDevices.some(d => d.deviceId === firstPad));
  assert.equal(server.getStatus().activeTvDevice.deviceId, tvId);

  for (const endpoint of [PAIR + '/request', ticketEndpoint]) {
    for (const body of [{}, { role: 'TV' }, { role: ['pad'] }]) {
      assert.equal((await request(endpoint, { body, cookie: tv.cookie })).status, 400);
    }
  }
  assert.equal((await request('/cast/api/session', { cookie: tv.cookie })).status, 400);
  assert.equal((await request(session('unknown'), { cookie: tv.cookie })).status, 400);
  assert.equal((await request(session('tv') + '&role=pad', { cookie: tv.cookie })).status, 400);
  assert.equal((await connect('/cast/ws', tv.cookie)).status, 401);
  assert.equal((await connect(wsRole('unknown'), tv.cookie)).status, 401);
  assert.equal((await connect(wsRole('tv') + '&role=pad', tv.cookie)).status, 401);
});

test('平板短链全局最多四次并发，失权的慢解析不能写入频道库', async t => {
  const gate = deferred(), queued = deferred();
  let inputs = 0;
  const { server, authority } = castFixture({ resolveLiveInputRestricted: async () => {
    if (++inputs === 4) queued.resolve();
    await gate.promise;
    return { ok: true, platform: 'bilibili', roomId: '999' };
  } });
  const { request } = directTransport(t, server);
  const p1 = await (await pairCode(request, server, 'pad'))();
  const p2 = await (await pairCode(request, server, 'pad'))();
  const add = cookie => request(padEndpoint + '/channels/add', { body: { input: '999' }, cookie });
  const inFlight = [add(p1.cookie), add(p1.cookie), add(p2.cookie), add(p2.cookie)];
  await queued.promise;
  assert.equal((await add(p2.cookie)).status, 429);
  const p1Id = (await request(session('pad'), { cookie: p1.cookie })).data.deviceId;
  server.revokeDevice(p1Id);
  gate.resolve();
  assert.deepEqual((await Promise.all(inFlight)).map(r => r.status), [401, 401, 200, 200]);
  assert.equal(authority.getState().channels.filter(c => c.roomId === '999').length, 1);
  assert.equal((await add(p2.cookie)).status, 200);
});

test('静态入口和精确静态白名单，pad.html 修改后重建 dist 依赖集合', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-pad-static-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const distDir = path.join(root, 'dist'), assets = path.join(distDir, 'assets');
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.html'), 'desktop');
  fs.writeFileSync(path.join(distDir, 'pad.html'), '<script src="./assets/old.js"></script>');
  fs.writeFileSync(path.join(assets, 'old.js'), 'old');
  fs.writeFileSync(path.join(assets, 'new.js'), 'new');
  let devUrl;
  const { server } = castFixture({ distDir, getDevServerUrl: () => devUrl });
  const { request } = directTransport(t, server);
  assert.match((await request('/pad')).text, /old\.js/);
  for (const url of ['/pad/', '/pad/deep/subroute']) {
    const res = await request(url + '?slot=2');
    assert.deepEqual([res.status, res.headers.Location], [302, '/pad?slot=2']);
  }
  assert.equal((await request('/assets/old.js')).status, 200);
  assert.equal((await request('/assets/new.js')).status, 404);
  const padHtml = path.join(distDir, 'pad.html');
  fs.writeFileSync(padHtml, '<script src="./assets/new.js"></script>');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(padHtml, later, later);
  assert.equal((await request('/assets/old.js')).status, 404);
  assert.equal((await request('/assets/new.js')).status, 200);
  const blocked = ['/index.html', '/pad/../index.html', '/assets/../pad.html', '/%2e%2e/pad.html',
    '/src/pad/%2e%2e/pad.html', '/pad.html-extra', '/tv.html-extra', '/icon.png/evil', '/@fs/a'];
  for (const url of blocked) assert.equal((await request(url)).status, 404, url);

  devUrl = 'http://vite.test:5173';
  const upstream = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    upstream.push(new URL(url).pathname);
    assert.equal(init.redirect, 'error');
    const html = url.includes('.html') || url.endsWith('/missing.ts');
    return new Response(html ? 'dev HTML' : 'dev module', {
      headers: { 'content-type': html ? 'text/html' : 'application/javascript' },
    });
  });
  fs.unlinkSync(padHtml);
  assert.equal((await request('/pad')).status, 404);
  assert.deepEqual(upstream, []);
  fs.writeFileSync(path.join(root, 'pad.html'), 'source');
  assert.equal((await request('/pad')).text, 'dev HTML');
  assert.equal(upstream[0], '/pad.html');
  for (const module of ['/src/pad/app.tsx', '/src/shared/stage-layout.ts', '/src/shared/room-playback-delay.ts',
    '/src/shared/playback-danmaku-queue.ts', '/src/shared/watch-stats.ts',
    '/src/renderer/player/useSuperChatPosition.ts', '/src/shared/superchat-position.ts']) {
    assert.equal((await request(module)).text, 'dev module');
  }
  assert.equal((await request('/src/pad/missing.ts')).status, 404);
  const fetched = upstream.length;
  for (const url of [...blocked, '/src/shared/watch-stats-secret.ts', '/src/pad-private/app.tsx']) {
    assert.equal((await request(url)).status, 404, url);
  }
  assert.equal(upstream.length, fetched);
});


async function verifyCastFlow({ server, authority, refreshed, inputs }, { request, connect }) {
  const tv = await (await pairCode(request, server, 'tv'))();
  assert.equal(tv.status, 200);
  const tvWs = await connect(wsRole('tv'), tv.cookie);
  const tvWelcome = await tvWs.frame(m => m.type === 'TV_WELCOME');
  await tvWs.send({ type: 'TV_HELLO', codecs: { mseH264: true } });
  const tvStream = (await tvWs.frame(m => m.type === 'TV_STREAM' && m.stream.status === 'live')).stream;

  const remoteUrl = server.getStatus().remotePairingUrl;
  const oldQr = qrToken(server);
  assert.notEqual(new URL(server.refreshPadPairingQr().padPairingUrl).hash, '#pair=' + oldQr);
  assert.equal(server.getStatus().remotePairingUrl, remoteUrl);
  const remote = await request(PAIR + '/remote-qr', { body: { pairToken: new URL(remoteUrl).hash.slice(6) } });
  assert.match(remote.cookie, /^yl_cast_remote=/);
  const remoteWs = await connect(wsRole('remote'), remote.cookie);
  assert.equal((await remoteWs.frame(m => m.type === 'REMOTE_STATE')).tvOnline, true);
  assert.equal((await connect(wsRole('pad'), remote.cookie)).status, 401);
  const qr = (pairToken = qrToken(server), extra = {}) => request(PAIR + '/pad-qr', { body: { pairToken, ...extra } });
  assert.equal((await qr(oldQr)).status, 403);
  const proof = qrToken(server);
  assert.equal((await qr(proof, { deviceHint: {} })).status, 400);
  const racing = await Promise.all([qr(proof), qr(proof)]);
  assert.deepEqual(racing.map(r => r.status).sort(), [200, 403]);
  const pad = racing.find(r => r.status === 200);
  assert.match(pad.cookie, /^yl_cast_pad=/);
  assert.equal(pad.data.sessionToken, undefined);
  const doubleCookie = tv.cookie + '; ' + pad.cookie;

  const wsTicket = cookie => request(ticketEndpoint, { body: { role: 'pad' }, cookie });
  const tickets = await Promise.all(Array.from({ length: 4 }, () => wsTicket(pad.cookie)));
  assert.ok(tickets.every(r => r.status === 200));
  assert.equal((await wsTicket(pad.cookie)).status, 429);
  const wsUrl = wsRole('pad') + '&wsTicket=' + tickets[0].data.wsTicket;
  const padWs = await connect(wsUrl, doubleCookie);
  assert.equal(padWs.status, 101);
  assert.equal((await connect(wsUrl, doubleCookie)).status, 401);
  assert.equal((await connect(wsRole('pad') + '&wsTicket=', pad.cookie)).status, 401);
  assert.equal((await wsTicket(pad.cookie)).status, 200);
  await padWs.send({ type: 'PAD_HELLO', mode: 'connect', codecs });
  const welcome = await padWs.frame(m => m.type === 'PAD_WELCOME');
  noSecrets(welcome);

  const other = await (await pairCode(request, server, 'pad'))();
  const otherId = (await request(session('pad'), { cookie: other.cookie })).data.deviceId;
  const mismatch = wsRole('pad') + '&wsTicket=' + tickets[1].data.wsTicket;
  assert.equal((await connect(mismatch, other.cookie)).status, 401);
  assert.equal((await connect(mismatch, pad.cookie)).status, 401);
  assert.equal((await qr()).status, 200);
  assert.equal((await qr()).status, 200);
  const blockedQr = qrToken(server);
  const claim = await pairCode(request, server, 'pad');
  const [qrBusy, claimBusy] = await Promise.all([qr(blockedQr), claim()]);
  for (const result of [qrBusy, claimBusy]) {
    assert.equal(result.status, 409);
    assert.match(result.data.error, /4 台/);
  }
  assert.equal(qrToken(server), blockedQr);
  assert.equal(server.getStatus().pairedDevices.filter(d => d.role === 'pad').length, 4);
  server.revokeDevice(otherId);
  assert.equal((await qr(blockedQr)).status, 200);
  assert.equal((await claim()).status, 409);
  const freed = server.getStatus().pairedDevices.find(d => d.role === 'pad' && !d.connected);
  server.revokeDevice(freed.deviceId);
  assert.equal((await claim()).data.status, 'approved');
  assert.equal(server.getStatus().activeTvDevice.deviceId, tvWelcome.deviceId);

  const sc = padEndpoint + '/superchat?slotIndex=0';
  assert.deepEqual((await request(sc, { cookie: pad.cookie })).data, { ok: true, snapshot: null });
  assert.equal((await request(sc, { cookie: tv.cookie })).status, 401);
  assert.equal((await request(sc, { cookie: pad.cookie, headers: { host: 'other.test' } })).status, 421);
  assert.equal((await request(sc, { cookie: pad.cookie, headers: { origin: 'http://other.test' } })).status, 403);
  assert.equal((await request(sc + '&slotIndex=1', { cookie: pad.cookie })).status, 400);
  for (const value of ['', '3', '-1', 'NaN', '1.0']) {
    assert.equal((await request(padEndpoint + '/superchat?slotIndex=' + value, { cookie: pad.cookie })).status, 400);
  }

  const postPad = (endpoint, body, options = {}) => request(padEndpoint + endpoint, { body, cookie: pad.cookie, ...options });
  assert.equal((await postPad('/channels/add', { input: '100' }, { headers: { origin: 'http://other.test' } })).status, 403);
  assert.equal((await postPad('/channels/add', { input: '100' }, { cookie: tv.cookie })).status, 401);
  assert.deepEqual((await postPad('/channels/add', { input: '100' })).data, { ok: false, needsPlatform: true });
  assert.equal((await postPad('/channels/add', { input: '100', fallbackPlatform: 'web' })).status, 400);
  assert.equal((await postPad('/channels/add', { input: 'home' })).status, 400);
  assert.equal((await postPad('/channels/add', { input: 'https://example.org/' })).status, 400);
  const shortLink = 'https://xhslink.com/test';
  const added = await postPad('/channels/add', { input: shortLink, fallbackPlatform: 'xiaohongshu', group: '音乐', opId: 'add' });
  assert.equal(added.status, 200);
  assert.deepEqual(inputs.at(-1), [shortLink, 'xiaohongshu']);
  assert.deepEqual(refreshed.at(-1), [added.data.channel.id]);
  noSecrets(added.data);
  const id = added.data.channel.id;
  assert.equal(authority.getState().channels.find(c => c.id === id).url, privateUrl);
  assert.equal((await postPad('/channels/pin', { channelId: id, pinned: true, opId: 'pin' })).status, 200);
  assert.equal(authority.getState().channels.find(c => c.id === id).pinned, true);
  assert.equal((await postPad('/live-statuses/refresh', {})).status, 200);
  assert.equal(refreshed.at(-1), undefined);

  await padWs.send(open(0, { kind: 'channel', channelId: id }));
  const { stream } = await padWs.frame(m => m.type === 'PAD_SLOT_STREAM' && m.stream.status === 'live');
  assert.equal(server.getStatus().pairedDevices.find(d => d.deviceId === welcome.deviceId).activeSlotCount, 1);
  const tvMedia = tvStream.flvProxyUrl;
  const padMedia = stream.hlsProxyUrl;
  assert.equal((await request(tvMedia, { cookie: pad.cookie })).status, 403);
  assert.equal((await request(padMedia, { cookie: tv.cookie })).status, 403);
  assert.equal((await request(tvMedia, { cookie: doubleCookie })).status, 200);
  const manifest = await request(padMedia, { cookie: doubleCookie });
  assert.equal(manifest.status, 200);
  const segment = manifest.text.match(/\/cast\/media\/[\w-]+\.seg/)[0];
  assert.equal((await request(segment, { cookie: tv.cookie })).status, 403);
  assert.equal((await request(segment, { cookie: doubleCookie })).status, 200);
  assert.equal((await request(segment)).status, 401);

  assert.equal((await postPad('/channels/delete', { channelId: id, opId: 'delete' })).status, 200);
  const converted = (await padWs.frame(m => m.type === 'PAD_SLOT_STREAM' && m.stream.playRef?.kind === 'room')).stream;
  assert.equal(converted.hlsProxyUrl, padMedia);
  assert.equal(converted.mediaEpoch, stream.mediaEpoch);
  assert.equal(converted.channelId, undefined);
  assert.match(converted.playRef.roomRef, /^[\w-]+$/);
  noSecrets(converted);
  assert.equal((await request(segment, { cookie: doubleCookie })).status, 200);
  noSecrets(await padWs.frame(m => m.type === 'PAD_LIBRARY_SYNC' && !m.channels.some(c => c.id === id)));

  const takeover = await connect(wsRole('pad'), pad.cookie);
  await takeover.send({ type: 'PAD_HELLO', mode: 'takeover', codecs, restoreSlots: [open(0)] });
  const next = await takeover.frame(m => m.type === 'PAD_WELCOME');
  assert.deepEqual(next.slots[0], converted);
  assert.equal((await padWs.frame(m => m.type === 'PAD_TAKEN_OVER')).reason, 'replaced-by-new-tab');
  assert.equal(await padWs.closed(), 4002);
  const stale = await connect(wsRole('pad'), pad.cookie);
  await stale.send({ type: 'PAD_HELLO', mode: 'resume', codecs, controllerToken: welcome.controllerToken });
  assert.equal((await stale.frame(m => m.type === 'PAD_TAKEN_OVER')).reason, 'session-replaced');
  assert.equal(await stale.closed(), 4002);
  assert.equal(server.getStatus().pairedDevices.find(d => d.deviceId === welcome.deviceId).connected, true);
}

test('免监听集成覆盖真实路由、配对证明、WS 一次性票据与设备隔离', async t => {
  const fixture = castFixture();
  await verifyCastFlow(fixture, directTransport(t, fixture.server));
});


function loopbackTransport(t, origin) {
  const request = (url, { body, cookie, headers = {} } = {}) => new Promise((resolve, reject) => {
    const payload = body && JSON.stringify(body);
    const req = http.request(new URL(url, origin), {
      method: payload ? 'POST' : 'GET',
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(payload ? { Origin: origin, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        resolve({
          status: res.statusCode, text, cookie: res.headers['set-cookie']?.[0].split(';')[0],
          data: text.startsWith('{') ? JSON.parse(text) : undefined,
        });
      });
    });
    req.setTimeout(4000, () => req.destroy(new Error('回环 HTTP 请求超时')));
    req.on('error', reject);
    req.end(payload || undefined);
  });
  const connect = (url, cookie) => new Promise((resolve, reject) => {
    const ws = new WebSocket(origin.replace(/^http:/, 'ws:') + url, {
      headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}) }, handshakeTimeout: 4000,
    });
    t.after(() => ws.terminate());
    const frames = [], updates = new EventEmitter();
    let closeCode;
    ws.on('message', raw => {
      frames.push(JSON.parse(raw.toString('utf8')));
      updates.emit('frame');
    });
    ws.on('close', code => {
      closeCode = code;
      updates.emit('closed', code);
      updates.emit('frame');
    });
    ws.on('error', reject);
    ws.on('unexpected-response', (req, res) => {
      res.resume();
      resolve({ status: res.statusCode });
      req.destroy();
    });
    ws.once('open', () => resolve({
      status: 101,
      send: async frame => ws.send(JSON.stringify(frame)),
      frame: async predicate => {
        const signal = AbortSignal.timeout(4000);
        while (true) {
          const found = frames.findLast(predicate);
          if (found) return found;
          assert.equal(closeCode, undefined, '等待协议帧时 WS 已关闭');
          await once(updates, 'frame', { signal });
        }
      },
      closed: async () => closeCode ?? (await once(updates, 'closed', { signal: AbortSignal.timeout(4000) }))[0],
    }));
  });
  return { request, connect };
}

test('真实回环 E2E：TV 与 Pad 共存、双 Cookie 媒体隔离、配对、频道操作与 4002 接管', { timeout: 20_000 }, async t => {
  const upstream = http.createServer((req, res) => {
    if (req.url === '/index.m3u8') res.end('#EXTM3U\n#EXTINF:2,\nseg.ts\n');
    else res.end('media');
  });
  upstream.listen(0, '127.0.0.1');
  try {
    await once(upstream, 'listening');
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      t.skip(`当前环境拒绝监听 127.0.0.1（${error.code}）`);
      return;
    }
    throw error;
  }
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const mediaUrl = `http://127.0.0.1:${upstream.address().port}`;
  const fixture = castFixture({
    allowLoopbackBindForTest: true,
    proxyOptions: { allowLoopbackForTest: true },
    resolveStream: async req => ({
      ...live(req), flvUrl: mediaUrl + '/stream.flv', hlsUrl: mediaUrl + '/index.m3u8',
    }),
  });
  t.after(() => fixture.server.shutdown());
  const status = await fixture.server.updateConfig({ enabled: true, bindAddress: '127.0.0.1', port: 29427 });
  assert.equal(status.listening, true, status.error);
  await verifyCastFlow(fixture, loopbackTransport(t, new URL(status.padUrl).origin));
});


function biliFormat(format, codec, qn, suffix, host = 'https://cdn.example.org') {
  return {
    format: [{ format_name: format, codec: [{
      codec_name: codec, current_qn: qn, accept_qn: [qn], base_url: `/video-${qn}.${suffix}`,
      url_info: [{ host, extra: '' }],
    }] }],
  };
}

function mockBilibiliExtractor() {
  const source = {
    streams: [], liveStatus: 1, failRoomInfo: false, failPlayInfo: false,
  };
  const session = { cookies: { get: async () => [
    { name: 'SESSDATA', value: 'test' }, { name: 'buvid3', value: 'test' }, { name: 'LIVE_BUVID', value: 'test' },
  ] } };
  const restrictedFetcher = async input => {
    const url = new URL(input);
    if (url.pathname === '/room/v1/Room/get_info') {
      if (source.failRoomInfo) throw new Error('房间状态请求超时');
      return Response.json({ code: 0, data: { room_id: 123, live_status: source.liveStatus } });
    }
    if (url.pathname === '/xlive/web-room/v2/index/getRoomPlayInfo') {
      if (source.failPlayInfo) return Response.json({ code: -412, data: { live_status: 0 } });
      return Response.json({ code: 0, data: {
        live_status: source.liveStatus, playurl_info: { playurl: { stream: source.streams } },
      } });
    }
    return Response.json({ code: 0, data: {} });
  };
  const resolveStream = async req => {
    assert.equal(req.transportPolicy, 'restricted');
    return resolveDirectStream(req, session, { transportPolicy: 'restricted', restrictedFetcher });
  };
  return { source, resolveStream };
}

test('B 站真实抓流只按 Pad 可用容器选档，并回传确认的 AVC 与 AV1 编码', async t => {
  const { source, resolveStream } = mockBilibiliExtractor();
  source.streams = [biliFormat('flv', 'avc', 400, 'flv'), biliFormat('fmp4', 'avc', 10000, 'm3u8')];
  const { connect, proxy } = fixture(t, { resolveStream });
  const pad = await connect('flv-only', { codecs: { ...codecs, hlsJs: false } });
  await pad.command({ ...open(0), preferredLineId: 'hls' });
  assert.equal(pad.stream.container, 'flv', JSON.stringify(pad.frames));
  assert.equal(pad.stream.codec, 'avc');
  assert.equal(pad.stream.hlsProxyUrl, undefined);
  assert.deepEqual(pad.stream.qualities.map(q => q.id), ['400']);
  const both = await connect('both');
  await both.command(open(0));
  assert.equal(both.stream.container, 'hls');
  assert.equal(both.stream.codec, 'avc');

  source.streams = [biliFormat('flv', 'av1', 10000, 'flv'), biliFormat('flv', 'avc', 400, 'flv')];
  await pad.command(open(1));
  assert.equal(pad.stream.codec, 'av1');
  assert.ok(pad.stream.flvFallbackProxyUrl);
  assert.equal(proxy.getTicketCountForTest(), 4);
  const hlsOnly = await connect('hls-only', { codecs: { nativeHls: true, flvMse: false } });
  source.streams = [biliFormat('flv', 'avc', 10000, 'flv'), biliFormat('fmp4', 'avc', 400, 'm3u8')];
  await hlsOnly.command({ ...open(0), preferredLineId: 'flv-backup' });
  assert.equal(hlsOnly.stream.container, 'hls');
  assert.equal(hlsOnly.stream.flvProxyUrl, undefined);
  assert.deepEqual(hlsOnly.stream.qualities.map(q => q.id), ['400']);
});

test('切换主控可重新请求同一媒体代次降级，旧请求结束不会释放新主控的限制', async t => {
  const gates = [deferred(), deferred()];
  let downgrades = 0;
  const { connect } = fixture(t, { resolveStream: async req => {
    if (!req.supportedCodecs.hevcFlv) await gates[downgrades++].promise;
    return live(req);
  } });
  const first = await connect();
  await first.command(open(0));
  assert.equal(first.stream.codec, undefined);
  const command = { type: 'PAD_RECONNECT_SLOT', reason: 'hevc-decode-error', slotIndex: 0, expectedEpoch: 1 };
  const oldWork = first.command(command);
  const next = await connect('pad1', { mode: 'takeover' });
  const newWork = next.command(command);
  assert.equal(downgrades, 2);
  gates[0].resolve();
  await oldWork;
  await next.command(command);
  assert.match(next.ack.error, /已请求降级/);
  gates[1].resolve();
  await newWork;
  assert.equal(next.stream.mediaEpoch, 2);
  assert.equal(next.ack.ok, true);
});

test('冷恢复在旧主控占满抓流额度时排队，释放后只恢复仍空闲且未收到新指令的槽位', async t => {
  const gates = [deferred(), deferred(), deferred()];
  const firstRestore = deferred();
  const requests = [];
  const { connect, proxy } = fixture(t, { resolveStream: async req => {
    requests.push(req.roomId);
    if (/^10[0-2]$/.test(req.roomId)) await gates[Number(req.roomId) - 100].promise;
    if (req.roomId === '200') await firstRestore.promise;
    return live(req);
  } });
  const old = await connect();
  const displaced = [0, 1, 2].map(i => old.command(open(i, room(String(100 + i)))));
  const next = await connect('pad1', { mode: 'takeover', restoreSlots: [0, 1, 2].map(i => open(i, room(String(200 + i)))) });
  assert.equal(old.code, 4002);
  assert.deepEqual(requests, ['100', '101', '102']);
  assert.ok(next.welcome.slots.every(slot => slot.status === 'idle'));
  await next.command({ type: 'PAD_CLOSE_SLOT', slotIndex: 1 });
  gates[0].resolve();
  await tick();
  assert.deepEqual(requests, ['100', '101', '102', '200']);
  gates[1].resolve();
  gates[2].resolve();
  await Promise.all(displaced);
  firstRestore.resolve();
  await tick();
  assert.deepEqual(requests, ['100', '101', '102', '200', '202']);
  assert.equal(proxy.getTicketCountForTest(), 4);
  assert.deepEqual(next.frames.filter(f => f.type === 'PAD_SLOT_STREAM' && f.stream.status === 'live')
    .map(f => f.stream.roomId).sort(), ['200', '202']);
});

test('签名收藏按裸小红书房号重新添加会保留 URL，新签名和其他场次仍可更新', () => {
  const authority = new VersionedStateAuthority(state());
  const bare = privateUrl.split('?')[0];
  const add = url => authority.applyLibraryOperation({ type: 'add-channel', channel: { ...channel, url } });
  assert.equal(add(bare).channel.url, privateUrl);
  assert.equal(authority.getState().channels[0].url, privateUrl);
  const fresh = privateUrl.replace('SECRET', 'FRESH');
  assert.equal(add(fresh).channel.url, fresh);
  const otherRoom = '12345678905555';
  // 合并同主播的新场次时需使用新场次的地址。
  const hostId = 'hostabcdefghijkl';
  const retained = new VersionedStateAuthority({ ...state(), channels: [{ ...channel, hostId }] });
  const otherUrl = bare.replace(roomId, otherRoom);
  const result = retained.applyLibraryOperation({ type: 'add-channel', channel: {
    ...channel, roomId: otherRoom, url: otherUrl, hostId,
  } });
  assert.equal(result.channel.url, otherUrl);
  assert.equal(retained.getState().channels.length, 1);
});

test('到期定时删除临时签名引用，使用引用重开后槽位仍只存不透明引用', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 5000 });
  const { connect, controller, saved, requests, proxy } = fixture(t);
  const ws = await connect();
  await ws.command(open(0, fav));
  saved.channels = [];
  controller.notifyLibrarySynced(library(saved));
  const ref = ws.stream.playRef;
  await ws.command(open(1, ref));
  const dev = controller.devices.get('pad1');
  assert.equal(dev.roomRefs.get(ref.roomRef).internalRoomUrl, privateUrl);
  assert.ok(dev.slots.every(slot => slot.target?.internalRoomUrl === undefined));
  assert.equal(requests.at(-1).roomUrl, privateUrl);
  const epoch = ws.stream.mediaEpoch;
  t.mock.timers.tick(2 * 60 * 60 * 1000);
  assert.equal(dev.roomRefs.size, 0);
  assert.equal(controller.roomRefPruneTimer, undefined);
  assert.equal(ws.stream.mediaEpoch, epoch);
  assert.equal(ws.stream.status, 'live');
  assert.equal(proxy.getTicketCountForTest(), 4);
});


test('Pad 添加重放跳过短链解析并重试落盘，重放键按设备与操作隔离', async t => {
  const authority = new VersionedStateAuthority(state());
  let writes = 0, resolves = 0, syncs = 0;
  const { server } = castFixture({
    getPersistedState: () => authority.getState(),
    resolveLiveInputRestricted: async (input, platform) => {
      assert.equal(input, roomId);
      assert.equal(platform, 'xiaohongshu');
      if (++resolves > 1) throw new Error('解析目标已失效');
      return { ok: true, platform, roomId };
    },
    applyLibraryOperation: op => applyAuthoritativeLibraryOperation(authority, op, snap => {
      syncs++;
      server.notifyLibrarySynced(snap);
    }, async () => ++writes > 1),
    replayLibraryOperation: async opId => {
      const result = authority.getLibraryOperationReplay(opId);
      if (!result) return;
      writes++;
      return { ...result, persisted: true };
    },
  });
  const { request } = directTransport(t, server);
  const first = await (await pairCode(request, server, 'pad'))();
  const other = await (await pairCode(request, server, 'pad'))();
  const opId = 'retry';
  const add = cookie => request(padEndpoint + '/channels/add', { cookie, body: {
    input: roomId, fallbackPlatform: 'xiaohongshu', opId,
  } });
  const baseline = await add(first.cookie);
  assert.equal(baseline.status, 200);
  assert.equal(baseline.data.persisted, false);
  const { id } = baseline.data.channel;
  assert.equal(authority.getState().channels.find(c => c.id === id).url, privateUrl);
  const firstSyncs = syncs;
  const replay = await add(first.cookie);
  assert.deepEqual(replay.data, { ...baseline.data, persisted: true });
  assert.deepEqual([resolves, writes, syncs], [1, 2, firstSyncs]);
  assert.equal((await add(other.cookie)).status, 500);
  assert.equal(resolves, 2);
  const mutate = (endpoint, body) => request(padEndpoint + '/channels' + endpoint, {
    cookie: first.cookie, body: { channelId: id, opId, ...body },
  });
  assert.deepEqual((await mutate('/pin', { pinned: true })).data, { ok: true, persisted: true });
  assert.equal(authority.getState().channels.find(c => c.id === id).pinned, true);
  assert.deepEqual((await mutate('/delete')).data, { ok: true, persisted: true });
  assert.equal(authority.getState().channels.length, 0);
});

test('开播状态协调器只补刷到期目标，复用桌面刷新和在途探测', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const probe = [];
  const gate = deferred();
  const coordinator = new LiveStatusCoordinator(async targets => {
    probe.push(targets.map(target => target.id));
    if (probe.length === 3) await gate.promise;
    return {};
  }, () => {});
  coordinator.setChannels([channel, { ...channel, id: 'other', roomId: '12345678909999' }], false);
  await coordinator.refresh(['fav']);
  t.mock.timers.tick(30_000);
  await coordinator.refreshStale(60_000);
  assert.deepEqual(probe, [['fav'], ['other']]);
  t.mock.timers.tick(29_999);
  await coordinator.refreshStale(60_000);
  assert.equal(probe.length, 2);
  t.mock.timers.tick(1);
  const fallback = coordinator.refreshStale(60_000);
  const desktop = coordinator.refresh(['fav']);
  await tick();
  assert.deepEqual(probe, [['fav'], ['other'], ['fav']]);
  gate.resolve();
  await Promise.all([fallback, desktop]);
  await coordinator.refreshStale(60_000);
  assert.equal(probe.length, 3);
});

test('每台 Pad 在升级前独立限制待握手 WS，HELLO 和关闭均归还名额', async t => {
  const { server } = castFixture();
  const { request, connect } = directTransport(t, server);
  const pad = await (await pairCode(request, server, 'pad'))();
  const other = await (await pairCode(request, server, 'pad'))();
  const attach = (cookie = pad.cookie) => connect(wsRole('pad'), cookie);
  const active = await attach();
  await active.send({ type: 'PAD_HELLO', mode: 'connect', codecs });
  const first = await active.frame(m => m.type === 'PAD_WELCOME');
  const pending = await Promise.all(Array.from({ length: 4 }, () => attach()));
  assert.ok(pending.every(ws => ws.status === 101));
  assert.equal((await attach()).status, 429);
  assert.equal((await attach(other.cookie)).status, 101);
  await pending[0].send({ type: 'PAD_HELLO', mode: 'takeover', codecs });
  assert.equal(await active.closed(), 4002);
  assert.equal((await pending[0].frame(m => m.type === 'PAD_WELCOME')).deviceId, first.deviceId);
  assert.equal((await attach()).status, 101);
  assert.equal((await attach()).status, 429);
  pending[1].ws.close(1006);
  assert.equal((await attach()).status, 101);
  assert.equal((await attach()).status, 429);
});

test('长时间活跃的 FLV 根票超过 TTL 仍保持连接，流结束后可清理', async () => {
  let now = 0;
  const proxy = new CastStreamProxy({ nowFn: () => now });
  const upstream = new PassThrough();
  upstream.statusCode = 200;
  upstream.headers = {};
  proxy.openUpstreamWithRedirects = async url => ({ upstreamRes: upstream, finalUrl: url });
  const issue = (slotIndex, receiverId = 'pad') => proxy.registerRootTicketWithId({
    kind: 'flv', targetUrl: 'https://cdn.example.org/video.flv', receiverId, slotIndex, epoch: 1,
  });
  const active = issue(0);
  const inactive = issue(1);
  const fetchMedia = url => exchange((req, res) => proxy.handleMediaRequest(req, res, 'pad'), url);
  const response = fetchMedia(active.proxyUrl);
  await tick();
  assert.equal(proxy.getActiveStreamCountForReceiver('pad'), 1);
  now = 2 * 60 * 60 * 1000 + 1;
  assert.equal((await fetchMedia(inactive.proxyUrl)).status, 410);
  assert.equal(upstream.destroyed, false);
  assert.equal(proxy.getTicketCountForTest(), 1);
  upstream.end('持续播放');
  assert.equal((await response).text, '持续播放');
  assert.equal(proxy.getActiveStreamCountForReceiver('pad'), 0);
  assert.equal((await fetchMedia(active.proxyUrl)).status, 410);
  assert.equal(proxy.getTicketCountForTest(), 0);
});


test('抖音主备线路按实际 URL 标记编码，清除客户端不支持的 HLS 线路偏好', async () => {
  const flv = 'https://cdn.example.org/video.flv';
  const hls = 'https://cdn.example.org/video.m3u8';
  const streams = {
    origin: {
      main: { flv, sdk_params: JSON.stringify({ VCodec: 'av1' }) },
      backup: { hls, sdk_params: JSON.stringify({ VCodec: 'h264' }) },
    },
  };
  const restrictedFetcher = async input => {
    if (!String(input).includes('/webcast/room/web/enter/')) return new Response('');
    return Response.json({ data: { data: [{
      status: 2, stream_url: { live_core_sdk_data: { pull_data: { stream_data: JSON.stringify({ data: streams }) } } },
    }] } });
  };
  const resolve = extra => resolveDirectStream({
    platform: 'douyin', roomId: '1001', supportedCodecs: { av1Flv: true }, ...extra,
  }, {}, { transportPolicy: 'restricted', restrictedFetcher });
  const both = await resolve({});
  assert.deepEqual([both.flvUrl, both.flvCodec, both.hlsUrl, both.hlsCodec], [flv, 'av1', hls, 'avc']);
  const onlyFlv = await resolve({ supportedContainers: { flv: true, hls: false }, lineId: 'hls-backup' });
  assert.deepEqual([onlyFlv.flvUrl, onlyFlv.flvCodec, onlyFlv.hlsUrl], [flv, 'av1', undefined]);
  assert.deepEqual(onlyFlv.lines.map(line => line.id), ['flv']);
});


async function connectDouyinPad(t, withHls = true) {
  const main = {
    flv: 'https://cdn.example.org/live.flv',
    ...(withHls ? { hls: 'https://cdn.example.org/live.m3u8' } : {}),
    sdk_params: JSON.stringify({ VCodec: 'h264' }),
  };
  const restrictedFetcher = async input => {
    if (!String(input).includes('/webcast/room/web/enter/')) return new Response('');
    const stream_data = JSON.stringify({ data: { origin: { main } } });
    return Response.json({ data: { data: [{
      status: 2, stream_url: { live_core_sdk_data: { pull_data: { stream_data } } },
    }] } });
  };
  const { connect } = fixture(t, {
    resolveStream: req => resolveDirectStream(req, {}, { transportPolicy: 'restricted', restrictedFetcher }),
  });
  return connect();
}

const douyinRoom = { kind: 'room', platform: 'douyin', roomId: '1001' };

test('Pad 手选或自动切到抖音 HLS 后仍可切回 FLV', async t => {
  const pad = await connectDouyinPad(t);
  await pad.command(open(0, douyinRoom));
  for (const command of [
    { type: 'PAD_SELECT_LINE', lineId: 'hls' },
    { type: 'PAD_RECONNECT_SLOT', reason: 'prefer-hls' },
  ]) {
    assert.equal(pad.stream.container, 'flv');
    await pad.command({ ...command, slotIndex: 0, expectedEpoch: pad.stream.mediaEpoch });
    assert.equal(pad.stream.container, 'hls');
    assert.deepEqual(pad.stream.lines.map(line => [line.id, line.active]), [['flv', false], ['hls', true]]);
    await pad.command({ type: 'PAD_SELECT_LINE', lineId: 'flv', slotIndex: 0, expectedEpoch: pad.stream.mediaEpoch });
    assert.equal(pad.stream.container, 'flv');
  }
});

test('Pad 恢复抖音房间时已保存的 HLS 线路失效，仍可使用 FLV', async t => {
  const pad = await connectDouyinPad(t, false);
  await pad.command({ ...open(0, douyinRoom), preferredLineId: 'hls' });
  assert.equal(pad.stream.container, 'flv');
  assert.ok(pad.stream.flvProxyUrl);
  assert.deepEqual(pad.stream.lines.map(line => [line.id, line.active]), [['flv', true]]);
});

test('prefer-hls 让 B 站真实提取器先按 HLS 筛选档位和线路', async t => {
  const { source, resolveStream } = mockBilibiliExtractor();
  source.streams = [
    biliFormat('flv', 'avc', 10000, 'flv', 'https://gotcha.example.org'),
    biliFormat('fmp4', 'avc', 400, 'm3u8', 'https://mcdn.example.org'),
  ];
  const { connect, proxy, hooks } = fixture(t, { resolveStream });
  const pad = await connect();
  await pad.command({ ...open(0), preferredQualityId: '10000' });
  const first = pad.stream;
  assert.equal(first.container, 'flv');
  assert.equal(first.qualities.find(item => item.active).id, '10000');
  assert.equal(first.lines.find(item => item.active).label, '高速主线 1');
  await pad.command({ type: 'PAD_RECONNECT_SLOT', reason: 'prefer-hls', slotIndex: 0, expectedEpoch: first.mediaEpoch });
  assert.equal(pad.ack.ok, true);
  assert.equal(pad.stream.container, 'hls');
  assert.equal(pad.stream.mediaEpoch, first.mediaEpoch + 1);
  assert.equal(pad.stream.flvProxyUrl, undefined);
  assert.deepEqual(pad.stream.qualities.map(({ id, active }) => [id, active]), [['400', true]]);
  assert.equal(pad.stream.lines.find(item => item.active).label, '备线 1');
  assert.equal(proxy.getTicketCountForTest(), 1);
  assert.equal(hooks.length, 1);
});

test('B 站房间状态超时且播放接口失败时保留播放，确认下播时释放', async t => {
  const { source, resolveStream } = mockBilibiliExtractor();
  source.streams = [biliFormat('flv', 'avc', 400, 'flv')];
  const results = [];
  const { connect, proxy, hooks } = fixture(t, { resolveStream: async req => {
    const result = await resolveStream(req);
    results.push(result);
    return result;
  } });
  const pad = await connect();
  await pad.command(open(0));
  const first = pad.stream;
  const retry = { type: 'PAD_RECONNECT_SLOT', reason: 'timeout', slotIndex: 0, expectedEpoch: first.mediaEpoch };
  source.failRoomInfo = true;
  source.failPlayInfo = true;
  await pad.command(retry);
  assert.equal(results.at(-1).status, 'error');
  assert.equal(pad.ack.ok, false);
  assert.equal(pad.stream, first);
  assert.equal(proxy.getTicketCountForTest(), 1);
  assert.deepEqual(hooks.map(([action]) => action), ['+']);

  source.failRoomInfo = false;
  source.liveStatus = 0;
  await pad.command(retry);
  assert.equal(results.at(-1).status, 'offline');
  assert.equal(pad.stream.status, 'offline');
  assert.equal(pad.stream.mediaEpoch, first.mediaEpoch + 1);
  assert.equal(proxy.getTicketCountForTest(), 0);
  assert.deepEqual(hooks.map(([action]) => action), ['+', '-']);
});

test('保存小红书签名时解析百分号编码的参数名，并核对 URL 所指直播间', () => {
  const bare = privateUrl.split('?')[0];
  const encoded = privateUrl.replace('xsec_token', '%78sec%5Ftoken');
  const add = (previous, url) => {
    const authority = new VersionedStateAuthority({ ...state(), channels: [{ ...channel, url: previous }] });
    return authority.applyLibraryOperation({ type: 'add-channel', channel: { ...channel, url } }).channel.url;
  };
  assert.equal(add(encoded, bare), encoded);
  assert.equal(add(privateUrl, encoded), encoded);
  assert.equal(add(privateUrl.replace(roomId, '99987654321012'), bare), bare);
  assert.equal(add(privateUrl.replace('www.xiaohongshu.com', 'example.org'), bare), bare);
});

test('清晰度或线路切换失败且媒体代次不变时继续限制重复降级', async t => {
  let attempts = 0;
  const { connect } = fixture(t, { resolveStream: async req => {
    attempts++;
    if (req.qualityId === 'bad' || req.lineId === 'bad' || !req.supportedCodecs.hevcFlv) {
      return { ...live(req), ok: false, status: 'error' };
    }
    return live(req);
  } });
  const pad = await connect();
  await pad.command(open(0));
  const { mediaEpoch } = pad.stream;
  const send = (command, expectedEpoch = mediaEpoch) => pad.command({ slotIndex: 0, expectedEpoch, ...command });
  const downgrade = { type: 'PAD_RECONNECT_SLOT', reason: 'hevc-decode-error' };
  await send(downgrade);
  assert.match(pad.ack.error, /解析失败/);
  await send({ type: 'PAD_SELECT_QUALITY', qualityId: 'bad' });
  await send({ type: 'PAD_SELECT_LINE', lineId: 'bad' });
  assert.equal(pad.stream.mediaEpoch, mediaEpoch);
  await send(downgrade);
  assert.match(pad.ack.error, /已请求降级/);
  assert.equal(attempts, 4);
  await send({ type: 'PAD_SELECT_QUALITY', qualityId: '80' });
  assert.equal(pad.stream.mediaEpoch, mediaEpoch + 1);
  await send(downgrade, mediaEpoch + 1);
  assert.match(pad.ack.error, /解析失败/);
  assert.equal(attempts, 6);
});

test('小红书对签名页面 URL 使用 SHA-256，并保持按签名的缓存与在途隔离', async t => {
  cleanupStreamExtractor();
  t.after(cleanupStreamExtractor);
  const originalCreateHash = crypto.createHash;
  const hashed = [];
  t.mock.method(crypto, 'createHash', (...args) => {
    const hash = originalCreateHash(...args);
    const update = hash.update.bind(hash);
    hash.update = (...inputs) => {
      hashed.push([args[0], inputs[0]]);
      return update(...inputs);
    };
    return hash;
  });
  const oldUrl = privateUrl.replace('SECRET', 'signed-old');
  const newUrl = privateUrl.replace('SECRET', 'signed-new');
  const requests = [];
  const options = { transportPolicy: 'restricted', restrictedFetcher: async url => {
    requests.push(url);
    const title = url === oldUrl ? '旧签名' : '新签名';
    const payload = { liveStream: { liveStatus: 'success', roomData: { roomInfo: {
      status: 2, roomId, roomTitle: title,
      pullConfig: { h264: [{ master_url: 'https://live-source-play.xhscdn.com/live/room.flv', quality_type: 'HD' }] },
    } } } };
    return new Response(`<script>window.__INITIAL_STATE__=${JSON.stringify(payload)}</script>`);
  } };
  const fetchMeta = url => enrichXiaohongshuRoomMeta(roomId, url, options);
  const results = await Promise.all([fetchMeta(oldUrl), fetchMeta(oldUrl), fetchMeta(newUrl)]);
  assert.deepEqual(results.map(result => result.title), ['旧签名', '旧签名', '新签名']);
  assert.deepEqual(requests, [oldUrl, newUrl]);
  assert.equal((await fetchMeta(newUrl)).title, '新签名');
  assert.equal(requests.length, 2);
  assert.ok(hashed.some(([algorithm, input]) => algorithm === 'sha256' && input === oldUrl));
  assert.ok(hashed.some(([algorithm, input]) => algorithm === 'sha256' && input === newUrl));
});

test('仅有效 PAD_HELLO 归还待握手配额，关闭中的连接计入每台 Pad 的总配额', async t => {
  class ClosingSocket extends Socket {
    close(code) { this.code = code; this.readyState = 2; }
    finishClose() { super.close(this.code ?? 1000); }
  }

  const { server } = castFixture();
  const { request, connect } = directTransport(t, server, () => new ClosingSocket());
  const pad = await (await pairCode(request, server, 'pad'))();
  const attach = () => connect(wsRole('pad'), pad.cookie);
  const pending = await Promise.all(Array.from({ length: 4 }, attach));
  const badHellos = [
    { mode: 'invalid' },
    { mode: 'connect', restoreSlots: [open(0), open(0)] },
    { mode: 'resume', controllerToken: 'stale' },
  ];
  for (const [i, hello] of badHellos.entries()) {
    await pending[i].send({ type: 'PAD_HELLO', ...hello });
    assert.equal(pending[i].ws.readyState, 2);
    assert.equal((await attach()).status, 429);
  }
  await pending[3].send({ type: 'PAD_HELLO', mode: 'connect', codecs });
  assert.ok(pending[3].ws.welcome);
  let active = pending[3];
  const closing = pending.slice(0, 3);
  for (let i = 4; i < 8; i++) {
    const takeover = await attach();
    assert.equal(takeover.status, 101);
    await takeover.send({ type: 'PAD_HELLO', mode: 'takeover', codecs });
    assert.ok(takeover.ws.welcome);
    assert.equal(active.ws.readyState, 2);
    closing.push(active);
    active = takeover;
  }
  assert.equal((await attach()).status, 429);
  closing.shift().ws.finishClose();
  const admitted = await attach();
  assert.equal(admitted.status, 101);
  for (const item of [...closing, admitted, active]) item.ws.finishClose();
});

