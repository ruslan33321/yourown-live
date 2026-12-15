const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const https = require('node:https');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { gzipSync } = require('node:zlib');

const {
  VersionedStateAuthority,
  mergeCastRemoteSettings,
} = require('../dist-electron/shared/cast-command.js');
const { isSafeChannelId, parseBackupChannels } = require('../dist-electron/shared/platforms.js');
const { PaneNavigation, matchesPanePlayback, matchesWebviewBookmarkTarget } = require('../dist-electron/shared/pane-navigation.js');
const { finishStateSaveForQuit, StatePersistence } = require('../dist-electron/main/state-persistence.js');
const { CastServer } = require('../dist-electron/main/cast-server.js');
const { applyAuthoritativeLibraryOperation } = require('../dist-electron/main/library-operation.js');
const { LiveStatusCoordinator } = require('../dist-electron/main/live-status-coordinator.js');
const { projectPadChannelItem, projectPadAuthSummary } = require('../dist-electron/main/pad-projection.js');
const { normalizeLiveTarget, projectRestrictedLiveInputFailure, requestRestrictedHttp } = require('../dist-electron/main/restricted-http.js');
const {
  checkLiveStatuses,
  cleanupStreamExtractor,
  enrichXiaohongshuRoomMeta,
  resolveDirectStream,
  resolveDouyuRealRid,
} = require('../dist-electron/main/stream-extractor.js');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function channel(id, roomId, extra = {}) {
  return {
    id, platform: 'huya', roomId, url: `https://www.huya.com/${roomId}`,
    name: roomId, group: '综合', pinned: false, createdAt: 1,
    ...extra,
  };
}

function initialState(channels) {
  const [first] = channels;
  return {
    channels,
    revision: 1,
    settings: {
      layout: '1x1', customGroups: ['自定义'], hiddenDefaultGroups: ['综合'],
      sidebarCollapsed: false, soloSlotIndex: null, danmakuEnabled: true,
      panes: [{
        slotIndex: 0, channelId: first?.id, url: first?.url, platform: first?.platform,
        title: first?.name, mode: 'pure', muted: true, volume: 0.4,
      }],
    },
  };
}

test('频道操作交错时保留重命名、分组变更、置顶和相对移动', async () => {
  const a = channel('a', '100', { group: '自定义' });
  const b = channel('b', '200', { group: '自定义' });
  const c = channel('c', '300');
  const authority = new VersionedStateAuthority(initialState([b, a]));
  const slowSave = deferred();
  const events = [];
  const apply = (op, persist = async () => true) => applyAuthoritativeLibraryOperation(
    authority, op, (snapshot) => events.push(snapshot), persist
  );

  const renaming = apply({ type: 'rename-channel', channelId: 'b', name: '桌面备注', group: '综合' }, () => slowSave.promise);
  await apply({ type: 'set-pinned', channelId: 'a', pinned: true, opId: 'pad-pin-a' });
  await apply({ type: 'rename-group', oldName: '自定义', newName: '常看' });
  await apply({ type: 'set-pinned', channelId: 'b', pinned: true });
  await apply({ type: 'add-channel', channel: c });
  await apply({ type: 'move-channel', channelId: 'a', targetChannelId: 'b', position: 'before' });
  slowSave.resolve(true);
  assert.equal((await renaming).persisted, true);

  const latest = authority.getState();
  assert.deepEqual(latest.channels.map((item) => [item.id, item.group, item.pinned]), [
    ['c', '综合', false], ['a', '常看', true], ['b', '综合', true],
  ]);
  assert.deepEqual(latest.settings.customGroups, ['常看']);
  assert.deepEqual(latest.settings.hiddenDefaultGroups, []);
  assert.equal(latest.settings.panes[0].title, '桌面备注');
  assert.equal(latest.channels[2].remarkLocked, true);
  assert.equal(latest.channels[2].groupLocked, true);
  assert.deepEqual(events.map((event) => event.libraryRevision), [2, 3, 4, 5, 6, 7]);

  const stale = initialState([b, a]);
  stale.settings.sidebarCollapsed = true;
  const merged = authority.acceptDesktopSnapshot(stale).state;
  assert.equal(merged.libraryRevision, latest.libraryRevision);
  assert.deepEqual(merged.channels, latest.channels);
  assert.equal(merged.settings.panes[0].title, '桌面备注');
  assert.deepEqual(merged.settings.customGroups, ['常看']);
  assert.deepEqual(merged.settings.hiddenDefaultGroups, []);
  assert.equal(merged.settings.sidebarCollapsed, true);
});

test('只改频道分组也会在同一事务内同步窗格标题', () => {
  const a = channel('a', '100');
  const state = initialState([a]);
  state.settings.panes[0].title = '直播原标题';
  const authority = new VersionedStateAuthority(state);
  const renamed = authority.applyLibraryOperation({
    type: 'rename-channel', channelId: 'a', name: a.name, group: '调整后的分组',
  });
  assert.equal(renamed.snapshot.renamedChannelId, 'a');
  assert.equal(authority.getState().settings.panes[0].title, a.name);
  assert.equal(authority.acceptDesktopSnapshot(state).state.settings.panes[0].title, a.name);
});

test('真实磁盘队列首写失败后以最新编辑保存，重放 opId 不重复广播', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'livehub-state-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'state.json');
  const a = channel('a', '100');
  const authority = new VersionedStateAuthority(initialState([a]));
  const pin = { type: 'set-pinned', channelId: 'a', pinned: true, opId: 'retry-pin' };
  const published = [];
  const stateChanges = [];
  const secondWrite = deferred();
  const releaseWrite = deferred();
  let writes = 0;
  const persistence = new StatePersistence({
    getFilePath: () => filePath,
    getLatestState: () => authority.getState(),
    getWindowBounds: () => undefined,
    onStatusChanged: (failed) => stateChanges.push(failed),
    files: {
      ...fs,
      async writeFile(...args) {
        writes += 1;
        if (writes === 1) throw new Error('临时磁盘写入异常');
        secondWrite.resolve();
        await releaseWrite.promise;
        return fs.writeFile(...args);
      },
    },
  });
  t.after(() => persistence.pauseRetries());
  const apply = (op) => applyAuthoritativeLibraryOperation(
    authority, op, (snapshot) => published.push(snapshot),
    (changed) => changed || persistence.hasFailed ? persistence.saveLatest() : persistence.waitForIdle()
  );

  const first = await apply(pin);
  assert.equal(first.ok, true);
  assert.equal(first.persisted, false);
  assert.equal(authority.getState().channels[0].pinned, true);
  assert.equal(persistence.hasFailed, true);

  const edit = apply({ type: 'set-pinned', channelId: 'a', pinned: false });
  await secondWrite.promise;
  const retry = apply(pin);
  assert.equal(published.length, 2);
  releaseWrite.resolve();
  assert.equal((await edit).persisted, true);
  const replay = await retry;
  assert.equal(replay.persisted, true);
  assert.deepEqual(stateChanges, [true, false]);
  assert.equal(writes, 2);
  const saved = JSON.parse(await fs.readFile(filePath, 'utf8'));
  assert.equal(saved.channels[0].pinned, false);
  assert.deepEqual(replay.snapshot.channels, saved.channels);
  assert.equal(saved.revision, authority.getRevision());

  const add = { type: 'add-channel', channel: channel('c', '300'), opId: 'retry-add' };
  assert.equal((await apply(add)).persisted, true);
  assert.equal((await apply(add)).snapshot.channels.filter(({ id }) => id === 'c').length, 1);
  assert.equal(published.length, 3);
});

test('保存队列自动重试，退出保存区分失败、超时和恢复', async () => {
  const state = initialState([channel('a', '100')]);
  const statuses = [];
  const recovered = deferred();
  let writes = 0;
  let nextWrite = 'fail';
  const blocked = deferred();
  const queue = new StatePersistence({
    getFilePath: () => '/tmp/fake-state.json',
    getLatestState: () => state,
    getWindowBounds: () => undefined,
    retryDelayMs: 1,
    onStatusChanged: (failed) => {
      statuses.push(failed);
      if (!failed) recovered.resolve();
    },
    files: {
      async mkdir() {},
      async writeFile() {
        writes += 1;
        if (nextWrite === 'fail') throw new Error('磁盘不可写');
        if (nextWrite === 'blocked') await blocked.promise;
      },
      async rename() {},
    },
  });
  assert.equal(await queue.flushForQuit(100), 'failed');
  nextWrite = 'ok';
  await recovered.promise;
  assert.equal(writes, 2);
  assert.deepEqual(statuses, [true, false]);

  let latest = state;
  const quitting = new StatePersistence({
    getFilePath: () => '/tmp/fake-state.json',
    getLatestState: () => latest,
    getWindowBounds: () => undefined,
    files: {
      async mkdir() {},
      async writeFile() { await blocked.promise; },
      async rename() {},
    },
  });
  quitting.pauseRetries();
  assert.equal(await quitting.flushForQuit(10), 'timeout');
  latest = { ...state, revision: 2 };
  blocked.resolve();
  assert.equal(await quitting.flushForQuit(100), 'saved');
});

test('小红书按主播去重，元数据写入校验直播目标并尊重备注和分组锁定', () => {
  const roomA = '570588888888888888';
  const roomB = '570588888888888889';
  const hostId = '60123456789abcdef0123456';
  const saved = channel('a', roomA, {
    platform: 'xiaohongshu', url: `https://www.xiaohongshu.com/livestream/${roomA}?xsec_token=old`,
    name: roomA, group: '自定义', remarkLocked: true, groupLocked: true, pinned: true, hostId,
  });
  const authority = new VersionedStateAuthority(initialState([saved]));
  const url = `https://www.xiaohongshu.com/livestream/${roomB}?xsec_token=new`;
  const replacement = authority.applyLibraryOperation({
    type: 'add-channel', channel: { ...saved, id: 'b', roomId: roomB, url, name: '候选名', remarkLocked: false },
  });
  assert.equal(replacement.snapshot.channels.length, 1);
  assert.equal(replacement.channel.id, 'a');
  assert.equal(authority.getState().settings.panes[0].url, url);

  const enrich = {
    type: 'enrich-channel-meta', channelId: 'a', expectedPlatform: 'xiaohongshu',
    expectedRoomId: roomB, anchorName: '主播', category: 'LOL', hostId: 'https://invalid.test',
  };
  assert.equal(authority.applyLibraryOperation({ ...enrich, expectedRoomId: roomA }).ok, false);
  assert.equal(authority.applyLibraryOperation({ ...enrich, expectedPlatform: 'douyin' }).ok, false);
  assert.equal(authority.applyLibraryOperation({ ...enrich, expectedUrl: saved.url }).ok, false);
  const result = authority.applyLibraryOperation(enrich);
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.channels[0].name, roomA);
  assert.equal(result.snapshot.channels[0].group, '自定义');
  assert.equal(result.snapshot.channels[0].hostId, hostId);

  const unlocked = new VersionedStateAuthority(initialState([
    { ...saved, remarkLocked: false, groupLocked: false, hostId: undefined },
  ]));
  const meta = unlocked.applyLibraryOperation({ ...enrich, expectedRoomId: roomA });
  assert.equal(meta.channel.name, '主播');
  assert.equal(meta.channel.group, 'LOL');
  assert.equal(meta.channel.hostId, undefined);
});

test('导入去重并原子合并分组，删除与恢复默认分组沿用 Desktop 规则', () => {
  const authority = new VersionedStateAuthority(initialState([channel('a', '100', { group: 'LOL' })]));
  const result = authority.applyLibraryOperation({
    type: 'import-channels', channels: [channel('dup', '100'), channel('a', '200', { group: '导入分组' })],
    customGroups: ['空分组', 'LOL'], hiddenDefaultGroups: ['户外'],
  });
  assert.deepEqual(result.importCounts, { added: 1, skipped: 1 });
  assert.notEqual(result.snapshot.channels[0].id, 'a');
  assert.deepEqual(result.snapshot.customGroups, ['自定义', '空分组', '导入分组']);
  assert.deepEqual(result.snapshot.hiddenDefaultGroups, ['综合', '户外']);
  assert.equal(authority.applyLibraryOperation({ type: 'delete-group', name: 'LOL' }).snapshot.channels[1].group, '王者');
  assert.deepEqual(authority.applyLibraryOperation({ type: 'restore-default-groups' }).snapshot.hiddenDefaultGroups, []);
});

test('删除保留播放字段并防止旧快照复活引用，Remote 重放返回原始 ACK', () => {
  const a = channel('a', '100');
  const stale = initialState([a]);
  const authority = new VersionedStateAuthority(stale);
  assert.deepEqual(authority.applyLibraryOperation({ type: 'delete-channel', channelId: 'a' }).snapshot.clearedChannelIds, ['a']);
  for (const revision of [1, 1, 100]) {
    const { state } = authority.acceptDesktopSnapshot({ ...stale, revision });
    assert.deepEqual(state.channels, []);
    assert.deepEqual(state.settings.panes[0], { ...stale.settings.panes[0], channelId: null });
  }

  const cmd = { type: 'select-channel', slotIndex: 0, channelId: 'a' };
  const rejected = authority.applyRemoteCommand(cmd);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.changed, false);
  assert.equal(rejected.error, '频道已删除');

  const server = new CastServer({
    getPersistedState: () => authority.getState(),
    danmakuManager: { setCastCallbacks() {} },
    onRemoteCommand: (command) => authority.applyRemoteCommand(command),
  });
  const status = server.getStatus();
  assert.deepEqual([status.padUrl, status.padPairingUrl, status.padBootstrapExpiresAt], [null, null, null]);
  const device = { processedCmdIds: new Map() };
  const acks = [];
  const ws = { readyState: 1, send: (json) => acks.push(JSON.parse(json)) };
  const send = (id) => server.handleRemoteWsMessage(device, ws, {
    type: 'REMOTE_COMMAND', action: 'select-channel', channelId: 'a', cmdId: id,
  });
  send('deleted');
  authority.applyLibraryOperation({ type: 'add-channel', channel: a });
  send('deleted');
  send('exists');
  authority.applyLibraryOperation({ type: 'delete-channel', channelId: 'a' });
  send('exists');
  assert.deepEqual(acks, [
    { type: 'REMOTE_ACK', cmdId: 'deleted', ok: false, error: '频道已删除' },
    { type: 'REMOTE_ACK', cmdId: 'deleted', ok: false, error: '频道已删除', deduplicated: true },
    { type: 'REMOTE_ACK', cmdId: 'exists', ok: true },
    { type: 'REMOTE_ACK', cmdId: 'exists', ok: true, deduplicated: true },
  ]);
});

test('Desktop 只合并遥控命令涉及的窗格字段和设置', () => {
  const state = initialState([channel('a', '100')]);
  const local = {
    ...state.settings, layout: 'stage', customGroups: ['桌面自定义组'],
    panes: [{ ...state.settings.panes[0], title: '新标题', preferredQualityId: 'HD' }],
  };
  const authority = new VersionedStateAuthority(state);
  const cmd = { type: 'set-volume', slotIndex: 0, volume: 0.7 };
  const remote = authority.applyRemoteCommand(cmd);
  const merged = mergeCastRemoteSettings(local, remote.state.settings, cmd);
  assert.deepEqual(merged, { ...local, panes: [{ ...local.panes[0], volume: 0.7, muted: false }] });
});

// 在 Node 请求边界驱动真实流，DNS 与套接字操作保持可控。
function mockRequests(t, serve) {
  const requests = [];
  const request = (url, options, responseCallback) => {
    const req = new EventEmitter();
    req.end = () => {
      options.lookup(url.hostname, {}, (error, address, family) => {
        assert.ifError(error);
        const response = new PassThrough();
        const abort = () => response.destroy(options.signal.reason);
        options.signal.addEventListener('abort', abort, { once: true });
        response.once('close', () => options.signal.removeEventListener('abort', abort));
        const record = { url, options, address, family, response };
        requests.push(record);
        const send = (status, headers = {}) => {
          response.statusCode = status;
          response.rawHeaders = Object.entries(headers).flat();
          responseCallback(response);
        };
        serve(record, send);
      });
    };
    return req;
  };
  t.mock.method(http, 'request', request);
  t.mock.method(https, 'request', request);
  return requests;
}

const loopback = [{ address: '127.0.0.1', family: 4 }];
const publicIp = [{ address: '1.1.1.1', family: 4 }];

test('受限 HTTP 在请求前拦截不允许的域名、私网和混合 DNS 记录', async (t) => {
  const requests = mockRequests(t, () => assert.fail('不应连接 HTTP 目标'));
  let dnsCalls = 0;
  for (const input of ['http://localhost/', 'http://127.0.0.1/', 'http://192.168.1.10/', 'https://www.huya.com.evil.test/', 'https://mp.huya.com:8443/']) {
    await assert.rejects(requestRestrictedHttp(input, {}, {
      lookupAllFn: async () => { dnsCalls += 1; return publicIp; },
    }), /允许范围/);
  }
  assert.equal(dnsCalls, 0);
  for (const records of [loopback, [{ address: '192.168.1.10', family: 4 }], [...publicIp, { address: '::1', family: 6 }]]) {
    await assert.rejects(requestRestrictedHttp('https://www.huya.com/', {}, {
      lookupAllFn: async () => records,
    }), /DNS resolution/);
  }
  assert.equal(requests.length, 0);
});

test('受限 HTTP 固定 IP、保留 Host 和 TLS 域名并逐跳校验和移除凭证', async (t) => {
  const requests = mockRequests(t, ({ url, response }, send) => {
    if (url.pathname === '/start') {
      send(302, { Location: 'https://m.huya.com/finish' });
    } else if (url.pathname === '/private') {
      send(302, { Location: 'https://mp.huya.com/' });
    } else if (url.pathname === '/disallowed') {
      send(302, { Location: 'https://unlisted.example/' });
    } else if (url.pathname === '/list-limit') {
      send(302, { Location: 'https://www.huya.com/0' });
    } else if (/^\/\d+$/.test(url.pathname)) {
      send(302, { Location: `/${Number(url.pathname.slice(1)) + 1}` });
    } else if (url.pathname === '/app') {
      send(302, { Location: 'xhsdiscover://live_audience?room_id=570588888888888888' });
    } else {
      send(200);
      response.end('ok');
    }
  });
  const lookedUp = [];
  const lookupAllFn = async (hostname) => {
    lookedUp.push(hostname);
    return hostname === 'mp.huya.com' ? [{ address: '10.0.0.1', family: 4 }] : publicIp;
  };
  const ok = await requestRestrictedHttp('https://www.huya.com/start', {
    headers: { Host: 'bogus.test', Cookie: 'secret=1', Authorization: 'Bearer secret' },
  }, { lookupAllFn });
  assert.equal(await ok.response.text(), 'ok');
  assert.deepEqual(ok.visitedUrls, ['https://www.huya.com/start', 'https://m.huya.com/finish']);
  assert.deepEqual(requests.slice(0, 2).map(({ url, options, address, family }) => [
    url.hostname, options.headers.host, options.servername, options.agent, address, family, options.rejectUnauthorized,
  ]), [
    ['www.huya.com', 'www.huya.com', 'www.huya.com', false, '1.1.1.1', 4, true],
    ['m.huya.com', 'm.huya.com', 'm.huya.com', false, '1.1.1.1', 4, true],
  ]);
  assert.equal(requests[0].options.headers.cookie, 'secret=1');
  assert.equal(requests[0].options.headers.authorization, 'Bearer secret');
  assert.equal(requests[1].options.headers.cookie, undefined);
  assert.equal(requests[1].options.headers.authorization, undefined);
  assert.equal(requests[0].response.destroyed, true);

  await assert.rejects(requestRestrictedHttp('https://www.huya.com/private', {}, { lookupAllFn }), /DNS resolution/);
  await assert.rejects(requestRestrictedHttp('https://www.huya.com/disallowed', {}, { lookupAllFn }), /允许范围/);
  assert.equal(lookedUp.includes('unlisted.example'), false);
  assert.equal(requests.length, 4);
  const app = await requestRestrictedHttp('https://www.huya.com/app', {}, { lookupAllFn });
  assert.equal(app.appSchemeTarget.protocol, 'xhsdiscover:');
  assert.equal(requests.length, 5);
  await assert.rejects(requestRestrictedHttp('https://www.huya.com/list-limit', {}, { lookupAllFn }), /跳转次数/);
  assert.equal(requests.length, 11);
});

test('受限 HTTP 接受五个平台的指定短链、页面和接口域名', async (t) => {
  const hostnames = [
    'v.douyin.com', 'webcast.amemv.com', 'live.douyin.com', 'www.douyin.com', 'iesdouyin.com',
    'b23.tv', 'live.bilibili.com', 'api.live.bilibili.com', 'api.bilibili.com',
    'huya.com', 'm.huya.com', 'mp.huya.com',
    'douyu.com', 'www.douyu.com', 'open.douyucdn.cn', 'wxapp.douyucdn.cn', 'playweb.douyucdn.cn',
    'xhslink.com', 'www.xiaohongshu.com', 'edith.xiaohongshu.com',
  ];
  const requests = mockRequests(t, (_, send) => send(204));
  const responses = await Promise.all(hostnames.map((host) => requestRestrictedHttp(
    `https://${host}/`, {}, { lookupAllFn: async () => publicIp }
  )));
  assert.ok(responses.every(({ response }) => response.status === 204));
  assert.deepEqual(requests.map(({ url }) => url.hostname), hostnames);
});

test('受限 HTTP 的硬截止覆盖 DNS、外部中止和慢响应体，超限销毁响应流', async (t) => {
  const slowBodyStarted = deferred();
  const gzip = gzipSync(Buffer.alloc(4096, 65));
  const tinyCompressed = gzipSync(Buffer.from('x'));
  let slowNaturallyEnded = false;
  const requests = mockRequests(t, ({ url, response }, send) => {
    if (url.pathname === '/slow') {
      send(200);
      response.write('等待后续响应');
      slowBodyStarted.resolve(response);
      const finish = setTimeout(() => {
        slowNaturallyEnded = true;
        response.end('完成');
      }, 250);
      response.once('close', () => clearTimeout(finish));
    } else if (url.pathname === '/gzip') {
      send(200, { 'Content-Encoding': 'gzip', 'Content-Length': String(gzip.length) });
      response.end(gzip);
    } else if (url.pathname === '/compressed-wire') {
      send(200, { 'Content-Encoding': 'gzip' });
      response.end(tinyCompressed);
    } else if (url.pathname === '/wire') {
      send(200);
      response.write(Buffer.alloc(129));
    }
  });
  const pendingDns = deferred();
  await assert.rejects(requestRestrictedHttp('http://www.huya.com/slow', {}, {
    timeoutMs: 30, lookupAllFn: () => pendingDns.promise,
  }), /超时/);
  pendingDns.resolve(publicIp);
  await delay(0);
  assert.equal(requests.length, 0);

  const abort = new AbortController();
  const abortedDns = deferred();
  const aborting = requestRestrictedHttp('http://www.huya.com/slow', { signal: abort.signal }, {
    lookupAllFn: () => abortedDns.promise,
  });
  abort.abort(new Error('主动取消'));
  await assert.rejects(aborting, /主动取消/);
  abortedDns.resolve(publicIp);
  await delay(0);
  assert.equal(requests.length, 0);

  const waiting = requestRestrictedHttp('http://www.huya.com/slow', {}, {
    timeoutMs: 300, lookupAllFn: async () => { await delay(100); return loopback; }, allowLoopbackForTest: true,
  });
  const timedOut = assert.rejects(waiting, /abort|超时/i);
  const body = await Promise.race([slowBodyStarted.promise, timedOut.then(() => null)]);
  assert.ok(body, '应先收到响应头，再在读取正文时超过总时限');
  assert.equal(body.destroyed, false);
  await timedOut;
  assert.equal(body.destroyed, true);
  assert.equal(slowNaturallyEnded, false);
  assert.equal(requests[0].address, '127.0.0.1');

  const transport = { lookupAllFn: async () => publicIp, maxBodyBytes: 128 };
  await assert.rejects(requestRestrictedHttp('http://www.huya.com/wire', {}, transport), /体积/);
  await assert.rejects(requestRestrictedHttp('http://www.huya.com/gzip', {}, transport), /体积/);
  assert.equal(requests[1].response.destroyed, true);
  assert.equal(requests[2].response.destroyed, true);
  const decompressed = await requestRestrictedHttp('http://www.huya.com/gzip', {}, { ...transport, maxBodyBytes: 8192 });
  assert.equal((await decompressed.response.arrayBuffer()).byteLength, 4096);
  assert.ok(tinyCompressed.length > 2);
  await assert.rejects(requestRestrictedHttp('http://www.huya.com/compressed-wire', {}, {
    ...transport, maxBodyBytes: 2,
  }), /体积/);
  assert.equal(requests.at(-1).response.destroyed, true);
});

function xhsFixture(roomId, title, withStream = true) {
  const payload = {
    liveStream: {
      liveStatus: 'success',
      roomData: {
        hostInfo: { nickName: '主播' },
        roomInfo: {
          status: 2, roomId, roomTitle: title,
          pullConfig: { h264: withStream ? [{
            master_url: `https://live-source-play.xhscdn.com/live/${roomId}.flv`,
            quality_type: 'HD', quality_type_name: '原画',
          }] : [] },
        },
      },
    },
  };
  return new Response(`<script>window.__INITIAL_STATE__=${JSON.stringify(payload)}</script>`);
}

test('抓流、状态和小红书元数据的在途请求与缓存按传输策略和签名 URL 隔离', async (t) => {
  cleanupStreamExtractor();
  t.after(cleanupStreamExtractor);
  const roomId = '570588888888888888';
  const oldUrl = `https://www.xiaohongshu.com/livestream/${roomId}?xsec_token=old`;
  const newUrl = oldUrl.replace('=old', '=new');
  const desktopStarted = deferred();
  const desktopResponse = deferred();
  t.mock.method(globalThis, 'fetch', async () => {
    desktopStarted.resolve();
    return desktopResponse.promise;
  });
  const requested = [];
  const restrictedFetcher = async (url) => {
    requested.push(url);
    return xhsFixture(roomId, url === newUrl ? '新签名' : '受限传输');
  };
  const options = { transportPolicy: 'restricted', restrictedFetcher };
  const request = { platform: 'xiaohongshu', roomId, roomUrl: oldUrl, autoHighestQuality: true };
  const desktop = resolveDirectStream(request, {});
  await desktopStarted.promise;

  const restricted = await resolveDirectStream(request, {}, options);
  assert.equal(restricted.ok, true);
  assert.equal(restricted.title, '受限传输');
  const check = (roomUrl, targetVersion) => checkLiveStatuses([
    { id: 'xhs', platform: 'xiaohongshu', roomId, roomUrl, targetVersion },
  ], options);
  assert.equal((await check(oldUrl)).xhs.title, '受限传输');
  assert.equal((await check(newUrl)).xhs.title, '新签名');
  assert.equal((await enrichXiaohongshuRoomMeta(roomId, oldUrl, options)).title, '受限传输');
  assert.deepEqual(requested, [oldUrl, newUrl]);
  await check(oldUrl, 1);
  await check(oldUrl, 3);
  assert.deepEqual(requested, [oldUrl, newUrl, oldUrl, oldUrl]);

  desktopResponse.resolve(xhsFixture(roomId, '桌面传输'));
  assert.equal((await desktop).title, '桌面传输');
  assert.equal((await check(oldUrl)).xhs.title, '受限传输');
  assert.equal((await resolveDirectStream({ ...request, roomId: 'home' }, {}, options)).ok, false);
  assert.deepEqual(await checkLiveStatuses([{ id: 'home', platform: 'xiaohongshu', roomId: 'HOME' }], options), {});
});

test('斗鱼短房号缓存隔离 Desktop 和受限请求', async (t) => {
  const calls = [];
  const betard = (rid) => Response.json({ room: { room_id: rid, nickname: String(rid) } });
  t.mock.method(globalThis, 'fetch', async () => betard(812345));
  const roomId = 'pad-test-vanity';
  const desktop = await resolveDouyuRealRid(roomId);
  assert.equal(desktop.rid, '812345');

  const options = {
    transportPolicy: 'restricted',
    restrictedFetcher: async (url) => {
      calls.push(new URL(url).pathname);
      return betard(812346);
    },
  };
  assert.equal((await resolveDouyuRealRid(roomId, options)).rid, '812346');
  assert.equal((await resolveDouyuRealRid(roomId, options)).rid, '812346');
  assert.deepEqual(calls, [`/betard/${roomId}`, '/betard/812346']);
});

test('开播刷新单飞，目标 A→B→A、换签名和删除都淘汰旧结果，状态序号持续递增', async () => {
  const batches = [];
  const packets = [];
  let active = 0;
  let maxConcurrent = 0;
  const coordinator = new LiveStatusCoordinator(async (items) => {
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    const done = deferred();
    batches.push({ items, done });
    const result = await done.promise;
    active -= 1;
    return result;
  }, (packet) => packets.push(packet));
  const a = channel('a', '100');
  const b = channel('b', '570588888888888888', {
    platform: 'xiaohongshu', url: 'https://www.xiaohongshu.com/livestream/570588888888888888?xsec_token=old',
  });
  const b2 = { ...b, url: b.url.replace('=old', '=new') };
  const c = channel('c', '300');
  const d = channel('d', '400');
  const stable = channel('stable', '500');
  const live = (title) => ({ status: 'live', title, checkedAt: 80 });

  coordinator.setChannels([a, b, d, stable], false);
  const first = coordinator.refresh(['a', 'b', 'd', 'stable']);
  await delay(0);
  assert.equal(batches.length, 1);
  assert.equal(active, 1);
  const joined = coordinator.refresh(['a']);
  const joinedStable = coordinator.refresh(['stable']);
  coordinator.setChannels([channel('a', '101'), b, c, d, stable]);
  coordinator.setChannels([a, b2, c, stable]);
  assert.equal(batches.length, 1);
  batches[0].done.resolve({ a: live('过期 A'), b: live('旧签名'), d: live('已删除'), stable: live('保留') });
  await delay(0);

  assert.equal(packets.length, 1);
  assert.deepEqual(packets[0], { statusSeq: 1, statuses: { stable: live('保留') } });
  assert.equal(batches.length, 2);
  const secondById = Object.fromEntries(batches[1].items.map((item) => [item.id, item]));
  assert.deepEqual(Object.keys(secondById).sort(), ['a', 'b', 'c']);
  assert.equal(secondById.a.roomId, a.roomId);
  assert.ok(secondById.a.targetVersion > batches[0].items[0].targetVersion);
  assert.equal(secondById.b.roomUrl, b2.url);
  batches[1].done.resolve({ a: live('新 A'), b: live('新签名'), c: live('新增') });
  assert.deepEqual(await first, { stable: live('保留') });
  assert.deepEqual(await joined, {});
  assert.deepEqual(await joinedStable, { stable: live('保留') });
  assert.deepEqual(coordinator.getSnapshot().statuses, {
    stable: live('保留'), a: live('新 A'), b: live('新签名'), c: live('新增'),
  });

  coordinator.setChannels([a, b, c, stable]);
  assert.deepEqual(packets.map(({ statusSeq }) => statusSeq), [1, 2, 3]);
  assert.equal(Object.hasOwn(packets[2].statuses, 'b'), false);
  const final = coordinator.refresh(['b']);
  await delay(0);
  batches[2].done.resolve({ b: live('再次换签名') });
  assert.deepEqual(await final, { b: live('再次换签名') });
  assert.deepEqual(packets.map(({ statusSeq }) => statusSeq), [1, 2, 3, 4]);
  assert.equal(packets[3].statuses.b.title, '再次换签名');
  assert.equal(maxConcurrent, 1);
  assert.equal(batches.flatMap(({ items }) => items).filter(({ id }) => id === 'stable').length, 1);
});

test('Pad DTO 逐字段投影，隐去签名链接、主播 ID、Cookie 和鉴权账号', () => {
  const roomId = '570588888888888888';
  const candidate = channel('xhs', roomId, {
    platform: 'xiaohongshu', url: `https://www.xiaohongshu.com/livestream/${roomId}?xsec_token=private-token`,
    hostId: 'private-host', accountHint: 'private-account', cookie: 'private-cookie', uid: 'private-uid',
  });
  const projected = projectPadChannelItem(candidate, {
    status: 'live', title: '正在直播', checkedAt: 1, hostId: 'private-host', uid: 'private-uid',
  });
  assert.deepEqual(projected, {
    id: 'xhs', platform: 'xiaohongshu', roomId, name: roomId, group: '综合',
    pinned: false, liveStatus: 'live', liveTitle: '正在直播',
  });
  assert.equal(projectPadChannelItem({ ...candidate, platform: 'web' }), null);
  assert.equal(projectPadChannelItem({ ...candidate, roomId: ' HOME ' }), null);
  assert.deepEqual(normalizeLiveTarget('huya', ' 100 '), { platform: 'huya', roomId: '100' });

  const auth = projectPadAuthSummary({
    bilibili: {
      loggedIn: true, accountHint: 'private-account', cookies: ['private-cookie'],
      danmakuAuth: { ready: true, revision: 3, uid: 'private-uid' },
    },
  });
  assert.deepEqual(auth, {
    huya: { loggedIn: false, danmakuReady: false, revision: 0 },
    douyu: { loggedIn: false, danmakuReady: false, revision: 0 },
    bilibili: { loggedIn: true, danmakuReady: true, revision: 3 },
    douyin: { loggedIn: false, danmakuReady: false, revision: 0 },
    xiaohongshu: { loggedIn: false, danmakuReady: false, revision: 0 },
  });
  assert.doesNotMatch(JSON.stringify({ projected, auth }), /url|xsec_token|hostId|accountHint|cookies?|uid|private-/i);
});

test('受限斗鱼接口重试只读取目标 URL 的 Cookie', async () => {
  const cookieQueries = [];
  const signatures = [];
  const roomId = '812347';
  const mobile = { name: 'mobile_only', value: 'private-mobile', domain: 'm.douyu.com' };
  const desktop = { name: 'desktop_only', value: 'allowed-desktop', domain: 'www.douyu.com' };
  const liveSession = {
    cookies: {
      get: async (filter) => {
        cookieQueries.push(filter);
        if (filter.domain) return [mobile, desktop];
        return new URL(filter.url).hostname === 'www.douyu.com' ? [desktop] : [mobile];
      },
    },
    fetch: async () => assert.fail('受限模式不使用 Electron 的非受限请求'),
  };
  await resolveDirectStream({ platform: 'douyu', roomId }, liveSession, {
    transportPolicy: 'restricted',
    restrictedFetcher: async (url, init) => {
      const target = new URL(url);
      if (target.pathname.startsWith('/betard/')) {
        return Response.json({ room: { room_id: Number(roomId), show_status: 1, nickname: '主播' } });
      }
      if (target.pathname === '/swf_api/homeH5Enc') {
        signatures.push(new Headers(init.headers).get('cookie'));
        return signatures.length === 1 ? new Response('服务暂时不可用') : Response.json({ data: {} });
      }
      assert.fail(`未预期的路径 ${target.pathname}`);
    },
  });
  assert.deepEqual(signatures, ['desktop_only=allowed-desktop', 'desktop_only=allowed-desktop']);
  assert.equal(cookieQueries.filter(({ url }) => url?.includes('/swf_api/homeH5Enc')).length, 2);
  assert.ok(cookieQueries.every(({ url, domain }) => !domain && new URL(url).hostname === 'www.douyu.com'));
});

test('批量 enrich 跳过失效目标，一次提交和广播，后台请求不挤出用户重放记录', async () => {
  const a = channel('a', '100');
  const b = channel('b', '200');
  const authority = new VersionedStateAuthority(initialState([a, b]));
  const events = [];
  const apply = (op) => applyAuthoritativeLibraryOperation(
    authority, op, (snapshot) => events.push(snapshot), async () => true
  );
  const pin = { type: 'set-pinned', channelId: 'a', pinned: true, opId: '用户置顶' };
  await apply(pin);
  await apply({ type: 'set-pinned', channelId: 'a', pinned: false });
  const entries = [
    { channelId: 'a', expectedPlatform: 'huya', expectedRoomId: a.roomId, expectedUrl: a.url, anchorName: '主播甲' },
    { channelId: 'b', expectedPlatform: 'huya', expectedRoomId: b.roomId, expectedUrl: b.url, anchorName: '主播乙' },
    { channelId: 'a-stale', expectedPlatform: 'huya', expectedRoomId: a.roomId, anchorName: '过期' },
  ];
  const beforeRevision = authority.getLibrarySnapshot().libraryRevision;
  const batch = await apply({ type: 'enrich-channels-meta-batch', entries, opId: pin.opId });
  assert.deepEqual(batch.snapshot.channels.map(({ name }) => name), ['主播甲', '主播乙']);
  assert.equal(batch.snapshot.libraryRevision, beforeRevision + 1);
  assert.equal(events.length, 3);
  for (let i = 0; i < 270; i += 1) {
    authority.applyLibraryOperation({ type: 'enrich-channels-meta-batch', entries, opId: `batch-${i}` });
    authority.applyLibraryOperation({ type: 'enrich-channel-meta', ...entries[0], opId: `single-${i}` });
  }
  await apply(pin);
  assert.equal(authority.getState().channels[0].pinned, false);
  assert.equal(authority.getLibrarySnapshot().libraryRevision, beforeRevision + 1);
  assert.equal(events.length, 3);
});

test('删除后导入同 ID，旧窗格只保留播放字段，新的绑定可以正常保存', () => {
  const old = channel('same-id', '100', { name: '旧房间' });
  const latest = channel('same-id', '200', { name: '新房间' });
  const stale = initialState([old]);
  const authority = new VersionedStateAuthority(stale);
  const deleted = authority.applyLibraryOperation({ type: 'delete-channel', channelId: old.id });
  const inserted = authority.applyLibraryOperation({ type: 'import-channels', channels: [latest] });
  assert.equal(inserted.snapshot.channels[0].id, old.id);
  for (const revision of [stale.revision, deleted.snapshot.revision]) {
    const merged = authority.acceptDesktopSnapshot({ ...stale, revision }).state;
    assert.deepEqual(merged.settings.panes[0], { ...stale.settings.panes[0], channelId: null });
  }
  const current = authority.getState();
  const rebound = authority.acceptDesktopSnapshot({
    ...current,
    settings: { ...current.settings, panes: initialState([latest]).settings.panes },
  }).state;
  assert.equal(rebound.settings.panes[0].channelId, latest.id);
  assert.equal(rebound.settings.panes[0].url, latest.url);
});

test('备份 ID 安全边界会换发 ID，旧存档窗格迁移仍保留媒体和偏好', () => {
  const badIds = ['https://www.huya.com/100?xsec_token=secret', 'foo?bar', 'foo&bar',
    'xsec_token', ' leading', 'has space', 'x'.repeat(65), '__proto__'];
  const original = badIds.map((id, i) => channel(id, String(100 + i)));
  const parsed = parseBackupChannels([...original, channel('safe-Id_1', '999')]);
  assert.ok(parsed.every(({ id }) => isSafeChannelId(id)));
  assert.equal(new Set(parsed.map(({ id }) => id)).size, parsed.length);
  assert.equal(parsed.at(-1).id, 'safe-Id_1');
  original.forEach((item) => assert.equal(projectPadChannelItem(item), null));

  const stale = initialState(original);
  stale.settings.panes[0].preferredQualityId = 'HD';
  const authority = new VersionedStateAuthority(stale);
  const migrated = authority.getState();
  assert.ok(migrated.channels.every(({ id }) => isSafeChannelId(id)));
  assert.deepEqual(migrated.settings.panes[0], {
    ...stale.settings.panes[0], channelId: migrated.channels[0].id,
  });
});

test('自动选择分组时保留用户隐藏的默认分组，手动选择仍可恢复', () => {
  const a = channel('a', '100', { groupLocked: false });
  const authority = new VersionedStateAuthority(initialState([]));
  const result = authority.applyLibraryOperation({
    type: 'add-channel', channel: a, customGroupToEnsure: '综合',
  });
  assert.notEqual(result.channel.group, '综合');
  assert.deepEqual(result.snapshot.hiddenDefaultGroups, ['综合']);
  const explicit = authority.applyLibraryOperation({ type: 'add-channel', channel: { ...a, groupLocked: true } });
  assert.equal(explicit.channel.group, '综合');
  assert.deepEqual(explicit.snapshot.hiddenDefaultGroups, []);
});

test('同槽位遥控重选推进权威修订，迟到 Desktop 保存保留目标', () => {
  const initial = initialState([channel('a', '100')]);
  initial.settings.castTargetSlotIndex = 0;
  const authority = new VersionedStateAuthority(initial);
  const selection = authority.applyRemoteCommand({ type: 'select-slot', slotIndex: 0 });
  assert.equal(selection.ok, true);
  assert.equal(selection.changed, true);
  assert.equal(selection.revision, 2);
  const stale = { ...initial, settings: { ...initial.settings, castTargetSlotIndex: 1, sidebarCollapsed: true } };
  const merged = authority.acceptDesktopSnapshot(stale);
  assert.equal(merged.state.settings.castTargetSlotIndex, 0);
  assert.equal(merged.state.settings.sidebarCollapsed, true);
});

test('无效遥控动作和参数回失败 ACK，重复 cmdId 保留失败结果', () => {
  const state = initialState([channel('a', '100')]);
  const commands = [];
  const server = new CastServer({
    getPersistedState: () => state,
    onRemoteCommand: (command) => { commands.push(command); },
    danmakuManager: { setCastCallbacks() {} },
  });
  const device = { processedCmdIds: new Map() };
  const acks = [];
  const ws = { readyState: 1, send: (json) => acks.push(JSON.parse(json)) };
  const send = (cmdId, action, args = {}) => server.handleRemoteWsMessage(device, ws, {
    type: 'REMOTE_COMMAND', cmdId, action, ...args,
  });
  send('bad', 'unknown');
  send('bad', 'toggle-mute');
  send('volume', 'set-volume', { volume: '0.6' });
  send('prefs', 'update-danmaku-prefs', { danmakuArea: 'invalid' });
  send('valid', 'toggle-mute');
  assert.deepEqual(acks.map(({ ok, error, deduplicated }) => [ok, error, deduplicated]), [
    [false, '无效遥控指令', undefined], [false, '无效遥控指令', true],
    [false, '无效遥控指令', undefined], [false, '无效遥控指令', undefined], [true, undefined, undefined],
  ]);
  assert.equal(commands.length, 1);
});

test('受限短链失败只返回固定文案及校验过的待选平台房间号', () => {
  const secretUrl = 'https://xhslink.com/share?xsec_token=hidden&uid=private';
  const failure = {
    ok: false, reason: `落地点：${secretUrl}`, roomId: secretUrl, url: secretUrl, suggestedName: secretUrl,
  };
  for (const input of [failure, { ...failure, needsPlatform: true }]) {
    const clean = projectRestrictedLiveInputFailure(input);
    assert.doesNotMatch(JSON.stringify(clean), /https|xsec_token|hidden|uid|private|落地点/);
    assert.deepEqual(Object.keys(clean).sort(), ['needsPlatform', 'ok', 'reason']);
  }
  assert.equal(projectRestrictedLiveInputFailure({ ...failure, needsPlatform: true, roomId: '123abc' }).roomId, '123abc');
});

test('Desktop 确认开播后清理协调器的旧离线缓存，保留另一签名的缓存', async (t) => {
  cleanupStreamExtractor();
  t.after(cleanupStreamExtractor);
  const roomId = '570588888888888888';
  const url = `https://www.xiaohongshu.com/livestream/${roomId}?xsec_token=first`;
  const alternate = url.replace('=first', '=second');
  const a = channel('a', roomId, { platform: 'xiaohongshu', url });
  const b = channel('b', roomId, { platform: 'xiaohongshu', url: alternate });
  const offlineHtml = `<script>window.__INITIAL_STATE__=${JSON.stringify({
    liveStream: { liveStatus: 'end', roomData: { roomInfo: { status: 3, roomId, roomTitle: '已下播' } } },
  })}</script>`;
  const requested = [];
  let live = false;
  const coordinator = new LiveStatusCoordinator((items) => checkLiveStatuses(items, {
    transportPolicy: 'restricted',
    restrictedFetcher,
  }), () => {});
  async function restrictedFetcher(input) {
    requested.push(input);
    return live && input === url ? xhsFixture(roomId, '已重新开播') : new Response(offlineHtml);
  }
  coordinator.setChannels([a, b], false);
  const first = await coordinator.refresh(['a', 'b']);
  assert.equal(first.a.status, 'offline');
  assert.equal(first.b.status, 'offline');
  assert.equal((await coordinator.refresh(['a'])).a.status, 'offline');
  assert.equal(requested.length, 2);

  live = true;
  t.mock.method(globalThis, 'fetch', async () => xhsFixture(roomId, '已重新开播'));
  assert.equal((await resolveDirectStream({ platform: 'xiaohongshu', roomId, roomUrl: url }, {})).ok, true);
  const refreshed = await coordinator.refresh(['a', 'b']);
  assert.equal(refreshed.a.status, 'live');
  assert.equal(refreshed.b.status, 'offline');
  assert.equal(requested.length, 3);
  assert.equal(requested.at(-1), url);
});

test('同一小红书目标的独立取消信号各自控制请求，缓存也遵守已取消信号', { timeout: 2000 }, async (t) => {
  cleanupStreamExtractor();
  t.after(cleanupStreamExtractor);
  const roomId = '570588888888888888';
  const firstStarted = deferred();
  const secondStarted = deferred();
  const finishSecond = deferred();
  let calls = 0;
  const restrictedFetcher = (_url, init) => {
    calls += 1;
    if (calls === 1) {
      firstStarted.resolve();
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    }
    secondStarted.resolve();
    return finishSecond.promise;
  };
  const options = { transportPolicy: 'restricted', restrictedFetcher };
  const abortFirst = new AbortController();
  const abortSecond = new AbortController();
  const first = enrichXiaohongshuRoomMeta(roomId, undefined, { ...options, signal: abortFirst.signal });
  await firstStarted.promise;
  const second = enrichXiaohongshuRoomMeta(roomId, undefined, { ...options, signal: abortSecond.signal });
  await secondStarted.promise;
  abortFirst.abort();
  assert.equal(await first, null);
  finishSecond.resolve(xhsFixture(roomId, '第二个结果'));
  assert.equal((await second).title, '第二个结果');
  abortSecond.abort();
  assert.equal(await enrichXiaohongshuRoomMeta(roomId, undefined, { ...options, signal: abortSecond.signal }), null);
  assert.equal(calls, 2);
});

test('小红书受限 FLV 回退在上游忽略 Range 时只读取签名并提前销毁', async (t) => {
  cleanupStreamExtractor();
  t.after(cleanupStreamExtractor);
  const roomId = '570588888888888888';
  const html = await xhsFixture(roomId, '回退测试', false).text();
  let naturallyEnded = false;
  const requests = mockRequests(t, ({ url, response }, send) => {
    if (url.hostname === 'www.xiaohongshu.com') {
      send(200);
      response.end(html);
      return;
    }
    send(200, { 'Content-Length': String(1024 * 1024) });
    response.write('F');
    const more = setTimeout(() => response.write('LV接下来的直播内容'), 5);
    const finish = setTimeout(() => {
      naturallyEnded = true;
      response.end('自然结束');
    }, 250);
    response.once('close', () => {
      clearTimeout(more);
      clearTimeout(finish);
    });
  });
  const result = await resolveDirectStream({ platform: 'xiaohongshu', roomId }, {}, {
    transportPolicy: 'restricted',
    restrictedFetcher: async (url, init, options) =>
      (await requestRestrictedHttp(url, init, { ...options, lookupAllFn: async () => publicIp })).response,
  });
  assert.equal(result.ok, true);
  assert.equal(result.flvUrl, `https://live-source-play.xhscdn.com/live/${roomId}.flv`);
  assert.equal(requests.at(-1).options.headers.range, 'bytes=0-2');
  assert.equal(requests.at(-1).response.destroyed, true);
  assert.equal(naturallyEnded, false);
});

test('播放器确认状态跨其他频道刷新保留，目标换签与删除仍会清除', async () => {
  const a = channel('a', '100');
  const b = channel('b', '200');
  const oldProbe = deferred();
  const started = deferred();
  const packets = [];
  let calls = 0;
  const coordinator = new LiveStatusCoordinator((items) => {
    calls += 1;
    if (calls === 1) {
      started.resolve();
      return oldProbe.promise;
    }
    return Promise.resolve(Object.fromEntries(items.map((item) => [item.id, { status: 'offline', checkedAt: Date.now() }])));
  }, (packet) => packets.push(packet));
  coordinator.setChannels([a, b], false);
  const inFlight = coordinator.refresh(['a']);
  await started.promise;
  const binding = { channelId: a.id, platform: a.platform, roomId: a.roomId, expectedUrl: a.url };
  const observation = coordinator.capturePlayerObservation(binding);
  assert.ok(observation);
  coordinator.reportPlayerStatus({ ...binding, observation, status: 'live', title: '播放器已确认' });
  oldProbe.resolve({ a: { status: 'offline', checkedAt: Date.now() } });
  assert.equal((await inFlight).a.status, 'live');
  await coordinator.refresh(['b']);
  assert.equal(packets.at(-1).statuses.a.status, 'live');
  assert.equal(packets.at(-1).statuses.b.status, 'offline');

  coordinator.setChannels([{ ...a, url: `${a.url}?signed=new` }, b], false);
  coordinator.reportPlayerStatus({ ...binding, observation, status: 'live' });
  assert.equal(coordinator.getSnapshot().statuses.a, undefined);
  coordinator.setChannels([], false);
  assert.deepEqual(coordinator.getSnapshot().statuses, {});
});

test('异步收藏期间切台再切回会使旧窗格绑定失效，其他窗格保持独立', async () => {
  const navigation = new PaneNavigation();
  const save = deferred();
  const canBind = navigation.capture(0);
  const otherSlot = navigation.capture(1);
  const bindAfterSave = save.promise.then((ok) => ok && canBind());
  navigation.invalidate(0);
  navigation.invalidate(0);
  save.resolve(true);
  assert.equal(await bindAfterSave, false);
  assert.equal(otherSlot(), true);
  assert.equal(navigation.capture(0)(), true);
});

test('冷启动 EIO 和损坏 JSON 保护旧文件，恢复读取前保存与退出都不写盘', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'livehub-read-recovery-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'state.json');
  const original = initialState([channel('original', '123')]);
  const defaultState = initialState([channel('fallback', '777')]);
  const originalBytes = JSON.stringify(original);
  await fs.writeFile(filePath, originalBytes, 'utf8');

  let readMode = 'eio';
  let latest = defaultState;
  let writes = 0;
  let defaultCalls = 0;
  const recovery = [];
  const persistence = new StatePersistence({
    getFilePath: () => filePath,
    getLatestState: () => latest,
    getWindowBounds: () => undefined,
    readFile: async (file) => {
      if (readMode === 'eio') throw Object.assign(new Error('临时读盘失败'), { code: 'EIO' });
      if (readMode === 'invalid') return '{坏掉的 JSON';
      return fs.readFile(file, 'utf8');
    },
    onReadOnlyRecoveryChanged: (active) => recovery.push(active),
    files: {
      ...fs,
      async writeFile(...args) { writes += 1; return fs.writeFile(...args); },
    },
  });
  const attempt = () => persistence.readInitialState(JSON.parse, () => {
    defaultCalls += 1;
    return defaultState;
  });

  assert.equal(await attempt(), null);
  assert.equal(persistence.isReadOnlyRecovery, true);
  assert.equal(await persistence.saveLatest(), false);
  assert.equal(await persistence.flushForQuit(100), 'read-only');
  readMode = 'invalid';
  assert.equal(await attempt(), null);
  assert.equal(await persistence.saveLatest(), false);
  assert.equal(await persistence.flushForQuit(100), 'read-only');
  assert.equal(defaultCalls, 0);
  assert.equal(writes, 0);
  assert.equal(await fs.readFile(filePath, 'utf8'), originalBytes);

  readMode = 'ok';
  latest = await attempt();
  assert.deepEqual(latest, original);
  assert.deepEqual(recovery, [true, false]);
  assert.equal(await persistence.flushForQuit(100), 'saved');
  assert.equal(writes, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(filePath, 'utf8')), original);

  const missingFile = new StatePersistence({
    getFilePath: () => path.join(dir, 'new.json'),
    getLatestState: () => defaultState,
    getWindowBounds: () => undefined,
  });
  assert.equal(await missingFile.readInitialState(JSON.parse, () => defaultState), defaultState);
  assert.equal(missingFile.isReadOnlyRecovery, false);
  assert.equal(await missingFile.flushForQuit(100), 'saved');
});

test('无可见父窗时退出仍提示保存失败与超时，只读保护时直接结束', async () => {
  const outcomes = ['failed', 'timeout', 'saved'];
  const prompts = [];
  await finishStateSaveForQuit({
    flushForQuit: async () => outcomes.shift(),
  }, () => undefined, async (reason, parent) => {
    prompts.push({ reason, parent });
    return true;
  });
  assert.deepEqual(prompts, [{ reason: 'failed', parent: undefined }, { reason: 'timeout', parent: undefined }]);
  assert.deepEqual(outcomes, []);

  const parent = {};
  let attempts = 0;
  await finishStateSaveForQuit({
    flushForQuit: async () => { attempts += 1; return 'failed'; },
  }, () => parent, async (reason, actualParent) => {
    assert.equal(reason, 'failed');
    assert.equal(actualParent, parent);
    return false;
  });
  assert.equal(attempts, 1);
  await finishStateSaveForQuit({ flushForQuit: async () => 'read-only' }, () => undefined, async () => {
    assert.fail('只读恢复无需提示写盘');
  });
});

test('加载期间重选同一直播间时仍接收播放结果，旧导航不能写入元数据', async () => {
  const pane = { slotIndex: 0, url: 'https://www.huya.com/123', platform: 'huya', mode: 'pure', channelId: 'a' };
  const navigation = new PaneNavigation();
  const isCurrentMetadata = navigation.capture(pane.slotIndex);
  const loading = deferred();
  const completed = loading.promise.then(() => ({
    playback: matchesPanePlayback({ ...pane }, pane),
    metadata: isCurrentMetadata(),
  }));
  navigation.invalidate(pane.slotIndex);
  loading.resolve();
  assert.deepEqual(await completed, { playback: true, metadata: false });
  assert.equal(matchesPanePlayback({ ...pane, url: 'https://www.huya.com/456' }, pane), false);
  assert.equal(matchesPanePlayback({ ...pane, mode: 'full' }, pane), false);
});

test('包含签名 URL 的虎牙备份房间号从合法 URL 恢复，Pad DTO 拒绝泄漏', () => {
  const signedUrl = 'https://www.huya.com/123?xsec_token=private-signature';
  const migrated = parseBackupChannels([
    { ...channel('safe', signedUrl), url: signedUrl, name: undefined },
    { ...channel('bad', signedUrl), url: 'https://unrelated.invalid/123' },
  ]);
  assert.equal(migrated.length, 1);
  assert.equal(migrated[0].url, signedUrl);
  assert.equal(migrated[0].roomId, '123');
  assert.equal(migrated[0].name, 'huya 123');
  assert.equal(projectPadChannelItem(channel('safe', signedUrl)), null);
  const projection = projectPadChannelItem({
    ...migrated[0], name: signedUrl, group: '虎牙?xsec_token=hidden',
  }, { status: 'live', title: signedUrl, checkedAt: 1 });
  assert.equal(projection.name, '123');
  assert.equal(projection.group, '综合');
  assert.doesNotMatch(JSON.stringify(projection), /xsec_token|private-signature|https:|hidden/);

  for (const [platform, roomId] of [
    ['huya', 'anchor-hy'], ['douyu', '主播'],
    ['bilibili', '123'], ['douyin', 'anchor.douyin'], ['xiaohongshu', '570588888888888888'],
  ]) {
    const original = channel('safe', roomId, { platform });
    const result = projectPadChannelItem(original);
    assert.equal(result?.roomId ?? null, roomId === '主播' ? null : roomId);
    assert.equal(projectPadChannelItem({ ...original, roomId: roomId + '&key=secret' }), null);
  }
});

test('小红书 A→B→A 分别抓流，较早的 A 回包无法回写协调器', { timeout: 2000 }, async (t) => {
  cleanupStreamExtractor();
  t.after(cleanupStreamExtractor);
  const roomId = '570588888888888888';
  const url = `https://www.xiaohongshu.com/livestream/${roomId}?xsec_token=first`;
  const a = channel('same', roomId, { platform: 'xiaohongshu', url });
  const b = { ...a, url: url.replace('=first', '=second') };
  const firstRequest = deferred();
  const firstStarted = deferred();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (pageUrl) => {
    calls.push(pageUrl);
    if (calls.length === 1) {
      firstStarted.resolve();
      return firstRequest.promise;
    }
    return xhsFixture(roomId, pageUrl === b.url ? '新 B' : '新 A');
  });

  const coordinator = new LiveStatusCoordinator(async () => ({}), () => {});
  const extract = async (channel) => {
    const binding = { channelId: channel.id, platform: channel.platform, roomId, expectedUrl: channel.url };
    const observation = coordinator.capturePlayerObservation(binding);
    assert.ok(observation);
    const result = await resolveDirectStream({ platform: channel.platform, roomId, roomUrl: channel.url }, {});
    coordinator.reportPlayerStatus({ ...binding, observation, status: result.status, title: result.title });
    return result;
  };

  coordinator.setChannels([a], false);
  const oldA = extract(a);
  await firstStarted.promise;
  coordinator.setChannels([b], false);
  assert.equal((await extract(b)).title, '新 B');
  assert.equal(coordinator.getSnapshot().statuses.same.status, 'live');
  coordinator.setChannels([a], false);
  assert.equal((await extract(a)).title, '新 A');
  const current = coordinator.getSnapshot();
  assert.deepEqual(calls, [a.url, b.url, a.url]);

  firstRequest.resolve(new Response('', { status: 404 }));
  assert.equal((await oldA).status, 'offline');
  assert.deepEqual(coordinator.getSnapshot(), current);
});

test('侧栏添加时固定计划窗格，保存期间该窗格切台就取消自动打开', async () => {
  const navigation = new PaneNavigation();
  const state = initialState([channel('already-open', '100')]);
  state.settings.layout = '1x2';
  state.settings.panes.push({ slotIndex: 1, channelId: null, platform: null, url: null, mode: 'pure' });
  const save = deferred();
  const opening = navigation.captureChannelOpening(state.settings, 0);
  assert.equal(opening.slotIndex, 1);
  assert.equal(navigation.captureChannelOpening(state.settings, 1, 'already-open').slotIndex, 0);
  const library = [];
  const opened = [];
  const completion = save.promise.then((channel) => {
    library.push(channel);
    if (opening.isCurrent()) opened.push(opening.slotIndex);
  });
  navigation.invalidate(1);
  save.resolve(channel('new', '200'));
  await completion;
  assert.equal(library[0].id, 'new');
  assert.deepEqual(opened, []);
});

test('小红书同一主播换签后，较早的异步收藏解析不得提交', async () => {
  const roomId = '570588888888888888';
  const url = `https://www.xiaohongshu.com/livestream/${roomId}?xsec_token=first`;
  const target = { platform: 'xiaohongshu', roomId, url };
  const navigation = new PaneNavigation();
  const canBind = navigation.capture(0);
  const resolution = deferred();
  let guestUrl = url;
  let submitted = 0;
  const completion = resolution.promise.then(() => {
    if (canBind() && matchesWebviewBookmarkTarget(guestUrl, target)) submitted += 1;
  });
  assert.equal(matchesWebviewBookmarkTarget(guestUrl, target), true);
  guestUrl = url.replace('=first', '=second');
  assert.equal(matchesWebviewBookmarkTarget(guestUrl, target), false);
  resolution.resolve();
  await completion;
  assert.equal(submitted, 0);
});
