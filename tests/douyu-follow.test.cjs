/**
 * 斗鱼关注（特别关注 / 分组 / 最近访问）响应归一化。
 *
 * 斗鱼接口的响应外壳不统一：有的把 data 直接给数组，有的把 data 序列化成 JSON
 * 字符串（listwithspecial），未登录时又用 {code:-1,error:-1}。这里统一兜成渲染层
 * 能直接用的结构，坏条目跳过而不是抛错。
 */
const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  DOUYU_FOLLOW_CACHE_TTL_MS,
  parseDouyuEnvelope,
  normalizeSpecialList,
  normalizeGroupList,
  normalizeGroupMembers,
  normalizeRecentVisits,
  searchStreamers,
  isDouyuFollowCacheFresh,
} = require('../dist-electron/shared/douyu-follow.js');

test('parseDouyuEnvelope: data 是字符串时二次解析，损坏时 ok=false', () => {
  const ok = parseDouyuEnvelope({ error: 0, data: '{"list":[],"special_count":2}' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.data, { list: [], special_count: 2 });
  assert.equal(parseDouyuEnvelope({ error: 0, data: '{bad' }).ok, false);
  assert.equal(parseDouyuEnvelope('<html>').ok, false);
});

test('parseDouyuEnvelope: error/code = -1 或 msg 含未登录 → notLoggedIn', () => {
  assert.equal(
    parseDouyuEnvelope({ code: -1, error: -1, msg: '用户未登陆或token已过期' }).notLoggedIn,
    true
  );
  assert.equal(parseDouyuEnvelope({ error: 0, data: [] }).notLoggedIn, false);
});

test('normalizeSpecialList: 正常项、坏项跳过、去重、show_status 映射', () => {
  const list = normalizeSpecialList({
    error: 0,
    data: [
      { room_id: '9999', nickname: '甲', room_name: '标题甲', show_status: '1', room_src: 'a.jpg', cate_name: '联盟' },
      { room_id: '9999', nickname: '重复', show_status: '0' },
      { nickname: '无房间号' },
      { roomId: '8888', name: '乙', showStatus: 2 },
    ],
  });
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], {
    roomId: '9999',
    name: '甲',
    roomTitle: '标题甲',
    isLive: true,
    avatar: 'a.jpg',
    categoryName: '联盟',
  });
  assert.deepEqual(list[1], { roomId: '8888', name: '乙', isLive: false });
});

test('normalizeGroupList: 解析字符串化 data，字段缺失跳过', () => {
  const raw = {
    error: 0,
    data: JSON.stringify({
      list: [
        { group_id: 12, group_name: '常看', count: 5 },
        { group_name: '无id' },
      ],
      special_count: 3,
    }),
  };
  assert.deepEqual(normalizeGroupList(raw), [{ gid: '12', name: '常看', memberCount: 5 }]);
});

test('normalizeGroupMembers: 去重、hasMore 由 has_more 或长度决定', () => {
  const a = normalizeGroupMembers(
    {
      error: 0,
      data: {
        list: [
          { room_id: '1', nickname: 'A', show_status: '1' },
          { room_id: '1', nickname: 'A2' },
          { room_id: '2', nickname: 'B' },
        ],
      },
    },
    120
  );
  assert.equal(a.members.length, 2);
  assert.equal(a.hasMore, false);
  const b = normalizeGroupMembers(
    { error: 0, data: { list: [{ room_id: '1', nickname: 'A' }], has_more: true } },
    120
  );
  assert.equal(b.hasMore, true);
  const c = normalizeGroupMembers({ error: 0, data: [{ room_id: '1', nickname: 'A' }] }, 1);
  assert.equal(c.hasMore, true);
});

test('normalizeRecentVisits: visitedAt 秒转毫秒，支持 has_more', () => {
  const { recent, hasMore } = normalizeRecentVisits({
    error: 0,
    data: {
      list: [{ room_id: '7', nickname: 'C', show_status: '1', visit_time: 1765000000 }],
      has_more: 1,
    },
  });
  assert.equal(recent[0].visitedAt, 1765000000000);
  assert.equal(hasMore, true);
});

test('searchStreamers: 空串返回原列表，按昵称/标题/分区/房间号不区分大小写匹配', () => {
  const list = [
    { roomId: '100', name: 'Alpha', roomTitle: '上分', isLive: true, categoryName: 'LoL' },
    { roomId: '200', name: 'Beta', isLive: false },
  ];
  assert.equal(searchStreamers(list, '  ').length, 2);
  assert.equal(searchStreamers(list, 'lol')[0].roomId, '100');
  assert.equal(searchStreamers(list, '200')[0].name, 'Beta');
  assert.equal(searchStreamers(list, 'zzz').length, 0);
});

test('isDouyuFollowCacheFresh: TTL 内新鲜，过期/时钟倒退不新鲜', () => {
  assert.equal(isDouyuFollowCacheFresh(1000, 1000 + DOUYU_FOLLOW_CACHE_TTL_MS - 1), true);
  assert.equal(isDouyuFollowCacheFresh(1000, 1000 + DOUYU_FOLLOW_CACHE_TTL_MS), false);
  assert.equal(isDouyuFollowCacheFresh(2000, 1000), false);
});

test('实测形态：列表元素是 JSON 字符串时也能解析（special / group / listbygroup）', () => {
  const special = normalizeSpecialList({
    code: 0,
    data: [JSON.stringify({ room_id: 100, nickname: '斗鱼吃鸡赛事', room_name: '重播', show_status: 1, game_name: '热门游戏' })],
  });
  assert.equal(special.length, 1);
  assert.equal(special[0].roomId, '100');
  assert.equal(special[0].isLive, true);
  assert.equal(special[0].categoryName, '热门游戏');

  const groups = normalizeGroupList({
    error: 0,
    data: [JSON.stringify({ gid: 3, gname: '常看', count: 4 }), '{bad'],
  });
  assert.deepEqual(groups, [{ gid: '3', name: '常看', memberCount: 4 }]);

  const members = normalizeGroupMembers({
    error: 0,
    data: [JSON.stringify({ room_id: '55', nickname: '群友', show_status: 0 })],
  });
  assert.equal(members.members[0].name, '群友');
  assert.equal(members.members[0].isLive, false);
});

test('实测形态：visitedMoreList 用 pageCount/nowPage 判断还有下一页', () => {
  const first = normalizeRecentVisits({
    error: 0,
    data: { list: [{ room_id: '100', nickname: 'A', show_status: 1 }], nowPage: 1, pageCount: 3, total: 347 },
  });
  assert.equal(first.hasMore, true);
  assert.equal(first.recent[0].isLive, true);
  const last = normalizeRecentVisits({
    error: 0,
    data: { list: [{ room_id: '100', nickname: 'A' }], nowPage: 3, pageCount: 3, total: 347 },
  });
  assert.equal(last.hasMore, false);
});


test('parseDouyuEnvelope: 无 error 时 code 非 0 判失败，code 为字符串 "0" 判成功', () => {
  const fail = parseDouyuEnvelope({ code: 1009200001, data: null, msg: '非法参数' });
  assert.equal(fail.ok, false);
  assert.equal(fail.notLoggedIn, false);
  const ok = parseDouyuEnvelope({ code: '0', data: [] });
  assert.equal(ok.ok, true);
  const unauth = parseDouyuEnvelope({ code: '-1', msg: '未登录' });
  assert.equal(unauth.notLoggedIn, true);
});
