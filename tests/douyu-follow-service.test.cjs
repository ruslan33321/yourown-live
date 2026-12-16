/**
 * 斗鱼关注主进程取数服务：用注入的 cookie / HTTP / 时钟，方便单测伪造。
 * 所有请求走 deps.fetchHttp（主进程实现为 requestRestrictedHttp）。
 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  createDouyuFollowService,
  DOUYU_FOLLOW_ERROR,
  DOUYU_FOLLOW_ENDPOINTS,
} = require('../dist-electron/main/douyu-follow.js');

function makeService({ cookie = 'acf_auth=x; acf_uid=1', respond } = {}) {
  let now = 1000;
  const calls = [];
  const service = createDouyuFollowService({
    getCookieHeader: async () => cookie,
    fetchHttp: async (req) => {
      calls.push(req);
      return respond ? respond(req) : { status: 200, body: '{"error":0,"data":[]}' };
    },
    now: () => now,
  });
  return {
    service,
    calls,
    advance: (ms) => {
      now += ms;
    },
  };
}

const OK_OVERVIEW = (req) => {
  if (req.url === DOUYU_FOLLOW_ENDPOINTS.special) {
    return {
      status: 200,
      body: JSON.stringify({ error: 0, data: [{ room_id: '1', nickname: '甲', show_status: '1' }] }),
    };
  }
  if (req.url === DOUYU_FOLLOW_ENDPOINTS.groupList) {
    return {
      status: 200,
      body: JSON.stringify({
        error: 0,
        data: JSON.stringify({ list: [{ group_id: 5, group_name: 'G', count: 2 }] }),
      }),
    };
  }
  return {
    status: 200,
    body: JSON.stringify({
      error: 0,
      data: { list: [{ room_id: '2', nickname: '乙', visit_time: 1765000000 }], has_more: false },
    }),
  };
};

test('未登录：不发起任何请求，返回 loggedIn=false', async () => {
  const { service, calls } = makeService({ cookie: null });
  const res = await service.getOverview();
  assert.equal(res.ok, false);
  assert.equal(res.loggedIn, false);
  assert.deepEqual(res.special, []);
  assert.equal(calls.length, 0);
});

test('成功：三接口并发发出，带 cookie 与 form body；结果归一化', async () => {
  const { service, calls } = makeService({ respond: OK_OVERVIEW });
  const res = await service.getOverview();
  assert.equal(res.ok, true);
  assert.equal(res.loggedIn, true);
  assert.equal(res.special[0].roomId, '1');
  assert.deepEqual(res.groups, [{ gid: '5', name: 'G', memberCount: 2 }]);
  assert.equal(res.recent[0].roomId, '2');
  const byUrl = Object.fromEntries(calls.map((c) => [c.url, c]));
  assert.equal(calls.length, 3);
  assert.equal(byUrl[DOUYU_FOLLOW_ENDPOINTS.special].method, 'GET');
  assert.equal(byUrl[DOUYU_FOLLOW_ENDPOINTS.special].headers.cookie, 'acf_auth=x; acf_uid=1');
  assert.equal(byUrl[DOUYU_FOLLOW_ENDPOINTS.groupList].method, 'POST');
  assert.equal(byUrl[DOUYU_FOLLOW_ENDPOINTS.groupList].body, '{}');
  assert.match(
    byUrl[DOUYU_FOLLOW_ENDPOINTS.groupList].headers['content-type'],
    /x-www-form-urlencoded/
  );
  assert.match(byUrl[DOUYU_FOLLOW_ENDPOINTS.special].headers.referer, /douyu\.com/);
});

test('60s 缓存命中/force 绕过/过期重拉', async () => {
  const { service, calls, advance } = makeService({ respond: OK_OVERVIEW });
  await service.getOverview();
  await service.getOverview();
  assert.equal(calls.length, 3);
  await service.getOverview(true);
  assert.equal(calls.length, 6);
  advance(60_000);
  await service.getOverview();
  assert.equal(calls.length, 9);
});

test('HTTP 500 / 非 JSON / 抛错 → ok=false, loggedIn=true, 固定错误文案，且不写缓存', async () => {
  for (const respond of [
    () => ({ status: 500, body: '<html>' }),
    () => ({ status: 200, body: '<html>' }),
    () => {
      throw new Error('timeout');
    },
  ]) {
    const { service, calls } = makeService({ respond });
    const res = await service.getOverview();
    assert.equal(res.ok, false);
    assert.equal(res.loggedIn, true);
    assert.equal(res.error, DOUYU_FOLLOW_ERROR);
    assert.equal(calls.length, 3);
  }
});

test('cookie 存在但接口判未登录 → loggedIn=false 且不算加载失败', async () => {
  const { service } = makeService({
    respond: () => ({
      status: 200,
      body: JSON.stringify({ code: -1, error: -1, msg: '用户未登陆或token已过期' }),
    }),
  });
  const res = await service.getOverview();
  assert.equal(res.ok, false);
  assert.equal(res.loggedIn, false);
});

test('getGroupMembers: offset=120*(page-1)，page 默认 1，缓存按 gid+page，错误映射', async () => {
  const { service, calls } = makeService({
    respond: () => ({
      status: 200,
      body: JSON.stringify({
        error: 0,
        data: { list: [{ room_id: '9', nickname: 'Z', show_status: '1' }], has_more: false },
      }),
    }),
  });
  const r1 = await service.getGroupMembers('42');
  assert.equal(r1.ok, true);
  assert.equal(r1.members[0].roomId, '9');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, DOUYU_FOLLOW_ENDPOINTS.groupMembers);
  assert.equal(calls[0].body, 'gid=42&offset=0&sort=0&limit=120');
  await service.getGroupMembers('42');
  await service.getGroupMembers('42', 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body, 'gid=42&offset=120&sort=0&limit=120');
  const bad = makeService({ respond: () => ({ status: 503, body: '' }) });
  const rb = await bad.service.getGroupMembers('42');
  assert.equal(rb.ok, false);
  assert.equal(rb.error, DOUYU_FOLLOW_ERROR);
  const out = makeService({ cookie: null });
  const ro = await out.service.getGroupMembers('42');
  assert.equal(ro.loggedIn, false);
  assert.equal(out.calls.length, 0);
});

test('getRecentVisits: page 参数与缓存分开，错误映射', async () => {
  const { service, calls } = makeService({
    respond: () => ({
      status: 200,
      body: JSON.stringify({
        error: 0,
        data: { list: [{ room_id: '3', nickname: 'W' }], has_more: true },
      }),
    }),
  });
  const r1 = await service.getRecentVisits();
  assert.equal(r1.ok, true);
  assert.equal(r1.hasMore, true);
  assert.equal(calls[0].url, DOUYU_FOLLOW_ENDPOINTS.recentVisits + '?cid1=0&page=1');
  await service.getRecentVisits(1);
  assert.equal(calls.length, 1);
  await service.getRecentVisits(2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, DOUYU_FOLLOW_ENDPOINTS.recentVisits + '?cid1=0&page=2');
  const bad = makeService({ respond: () => ({ status: 500, body: 'oops' }) });
  const rb = await bad.service.getRecentVisits(1);
  assert.equal(rb.ok, false);
  assert.equal(rb.error, DOUYU_FOLLOW_ERROR);
});

test('force 刷新失败会清掉旧缓存，后续非 force 重新请求而不是读旧值', async () => {
  let fail = false;
  const { service, calls } = makeService({
    respond: (req) => (fail ? { status: 500, body: '' } : OK_OVERVIEW(req)),
  });
  assert.equal((await service.getOverview()).ok, true);
  assert.equal(calls.length, 3);
  fail = true;
  const bad = await service.getOverview(true);
  assert.equal(bad.ok, false);
  assert.equal(calls.length, 6);
  fail = false;
  const okAgain = await service.getOverview();
  assert.equal(okAgain.ok, true);
  assert.equal(calls.length, 9);
});


test('getGroupMembers / getRecentVisits 的 force 参数绕过 60s 缓存', async () => {
  const { service, calls } = makeService({
    respond: () => ({
      status: 200,
      body: JSON.stringify({ error: 0, data: { list: [{ room_id: '7', nickname: 'F', show_status: 1 }] } }),
    }),
  });
  await service.getGroupMembers('42');
  await service.getGroupMembers('42');
  assert.equal(calls.length, 1);
  await service.getGroupMembers('42', 1, true);
  assert.equal(calls.length, 2);
  await service.getRecentVisits(1);
  await service.getRecentVisits(1);
  assert.equal(calls.length, 3);
  await service.getRecentVisits(1, true);
  assert.equal(calls.length, 4);
});
