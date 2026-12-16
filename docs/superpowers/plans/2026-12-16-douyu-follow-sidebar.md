# 侧栏「斗鱼关注」块 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在侧栏筛选区与本地收藏列表之间加一个只读、可折叠的「斗鱼关注」块，列特别关注 / 分组 / 最近访问，点击任意主播按现有原生直播间路径打开且不入本地收藏。

**Architecture:** 纯函数归一化层放 `src/shared/douyu-follow.ts`；主进程服务 `src/main/douyu-follow.ts` 通过注入的 cookie 读取器与受限 HTTP 取数并做 60s 内存缓存，由两个 `livehub:*` IPC 暴露；渲染层 `DouyuFollowPanel.tsx` 自管请求与展开状态，挂在 `Sidebar.tsx`；点击回调最终落到 `App.tsx` 的 `openUnbookmarkedStreamerSmart`。

**Tech Stack:** TypeScript（Electron main + React 19 渲染层）、`node:test`、CDP 冒烟脚本。

**Spec:** `docs/superpowers/specs/2026-12-16-douyu-follow-sidebar-design.md`

## Global Constraints

- 分支只在 `feat/pane-identity` 上提交，绝不在 `main` 提交；提交身份 `user.name=yangchao`，提交信息 `type(scope): 主题` + 简短中文正文。
- **严禁删除任何文件**（只允许新建/编辑/重命名）。
- 不调用 `follow/list`（全量关注）；不把关注主播写入本地频道库；渲染层不得接触 cookie 值。
- 所有斗鱼请求必须经 `requestRestrictedHttp`（`src/main/restricted-http.ts`），不得裸 `fetch`。
- 验证命令：`npx tsc --noEmit`、`npx tsc -p tsconfig.electron.json`、`node --test tests/*.test.cjs`（基线 325 pass / 0 fail）。
- UI 改动必须有真实 Electron + CDP 验证（见 `AGENTS.md` 测试段）。
- 用户已确认的 UI 决策（来自设计文档 §3）：共用侧栏搜索框；块默认展开、分组默认收起；未登录仍占位；最近访问只第一页、有翻页信号才出「加载更多」；块独立刷新，不并入侧栏「刷新开播状态」。

## Review Focus

1. 斗鱼接口返回 HTML/非 JSON、超时或 500 —— 块内显示一行错误 + 重试，应用不崩、不弹窗（Task 2 测试 + Task 4 渲染分支）。
2. cookie 还在但已被斗鱼判为未登录（`error/code = -1` 或 msg 含「未登录」）—— 按未登录展示登录入口，不显示「加载失败」（Task 1/2 测试）。
3. 主播字段缺失、`room_id` 重复、`show_status` 缺失或为怪值 —— 跳过坏条目、按 roomId 去重、缺状态当作未开播（Task 1 测试）。
4. 接口返回 `data` 是 JSON 字符串（`listwithspecial` 已知如此）或已是对象 —— 两种都归一化；字符串损坏时按失败处理不抛错（Task 1 测试）。
5. 搜索词在三段都没命中 —— 显示一行「没有匹配的斗鱼关注」而不是留空白或隐藏块（Task 4 实现分支，由 Task 5 CDP 或源码护栏覆盖）。

---

### Task 1: 共享归一化层

**Files:**
- Create: `src/shared/douyu-follow.ts`
- Test: `tests/douyu-follow.test.cjs`

**Interfaces:**
- Consumes: 无（纯函数、无 Electron 依赖，可被 main 与 renderer 同时 import）
- Produces:
```ts
export const DOUYU_FOLLOW_CACHE_TTL_MS = 60_000;
export interface DouyuFollowStreamer { roomId: string; name: string; roomTitle?: string; isLive: boolean; avatar?: string; categoryName?: string; }
export interface DouyuFollowRecent extends DouyuFollowStreamer { visitedAt?: number; }
export interface DouyuFollowGroup { gid: string; name: string; memberCount: number; }
export interface DouyuFollowOverview {
  ok: boolean; loggedIn: boolean; error?: string;
  special: DouyuFollowStreamer[]; groups: DouyuFollowGroup[];
  recent: DouyuFollowRecent[]; recentHasMore: boolean;
}
export interface DouyuFollowGroupResult {
  ok: boolean; loggedIn: boolean; error?: string;
  members: DouyuFollowStreamer[]; hasMore: boolean;
}
export interface DouyuFollowRecentResult { ok: boolean; loggedIn: boolean; error?: string; recent: DouyuFollowRecent[]; hasMore: boolean; }
export interface DouyuEnvelope { ok: boolean; notLoggedIn: boolean; data?: unknown; message?: string; }
export function parseDouyuEnvelope(raw: unknown): DouyuEnvelope;
export function normalizeSpecialList(raw: unknown): DouyuFollowStreamer[];
export function normalizeGroupList(raw: unknown): DouyuFollowGroup[];
export function normalizeGroupMembers(raw: unknown, limit?: number): { members: DouyuFollowStreamer[]; hasMore: boolean };
export function normalizeRecentVisits(raw: unknown): { recent: DouyuFollowRecent[]; hasMore: boolean };
export function searchStreamers<T extends DouyuFollowStreamer>(list: T[], query: string): T[];
export function isDouyuFollowCacheFresh(fetchedAt: number, now: number): boolean;
```

- [ ] **Step 1: 写失败测试** `tests/douyu-follow.test.cjs`

```js
const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  DOUYU_FOLLOW_CACHE_TTL_MS, parseDouyuEnvelope, normalizeSpecialList, normalizeGroupList,
  normalizeGroupMembers, normalizeRecentVisits, searchStreamers, isDouyuFollowCacheFresh,
} = require('../dist-electron/shared/douyu-follow.js');

test('parseDouyuEnvelope: data 是字符串时二次解析，损坏时 ok=false', () => {
  const ok = parseDouyuEnvelope({ error: 0, data: '{"list":[],"special_count":2}' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.data, { list: [], special_count: 2 });
  assert.equal(parseDouyuEnvelope({ error: 0, data: '{bad' }).ok, false);
  assert.equal(parseDouyuEnvelope('<html>').ok, false);
});

test('parseDouyuEnvelope: error/code = -1 或 msg 含未登录 → notLoggedIn', () => {
  assert.equal(parseDouyuEnvelope({ code: -1, error: -1, msg: '用户未登陆或token已过期' }).notLoggedIn, true);
  assert.equal(parseDouyuEnvelope({ error: 0, data: [] }).notLoggedIn, false);
});

test('normalizeSpecialList: 正常项、坏项跳过、去重、show_status 映射', () => {
  const list = normalizeSpecialList({ error: 0, data: [
    { room_id: '9999', nickname: '甲', room_name: '标题甲', show_status: '1', room_src: 'a.jpg', cate_name: '联盟' },
    { room_id: '9999', nickname: '重复', show_status: '0' },
    { nickname: '无房间号' },
    { roomId: '8888', name: '乙', showStatus: 2 },
  ]});
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], { roomId: '9999', name: '甲', roomTitle: '标题甲', isLive: true, avatar: 'a.jpg', categoryName: '联盟' });
  assert.deepEqual(list[1], { roomId: '8888', name: '乙', isLive: false });
});

test('normalizeGroupList: 解析字符串化 data，字段缺失跳过', () => {
  const raw = { error: 0, data: JSON.stringify({ list: [
    { group_id: 12, group_name: '常看', count: 5 },
    { group_name: '无id' },
  ], special_count: 3 }) };
  assert.deepEqual(normalizeGroupList(raw), [{ gid: '12', name: '常看', memberCount: 5 }]);
});

test('normalizeGroupMembers: 去重、hasMore 由 has_more 或长度决定', () => {
  const a = normalizeGroupMembers({ error: 0, data: { list: [
    { room_id: '1', nickname: 'A', show_status: '1' },
    { room_id: '1', nickname: 'A2' },
    { room_id: '2', nickname: 'B' },
  ] } }, 120);
  assert.equal(a.members.length, 2);
  assert.equal(a.hasMore, false);
  const b = normalizeGroupMembers({ error: 0, data: { list: [{ room_id: '1', nickname: 'A' }], has_more: true } }, 120);
  assert.equal(b.hasMore, true);
  const c = normalizeGroupMembers({ error: 0, data: [{ room_id: '1', nickname: 'A' }] }, 1);
  assert.equal(c.hasMore, true);
});

test('normalizeRecentVisits: visitedAt 秒转毫秒，支持 has_more', () => {
  const { recent, hasMore } = normalizeRecentVisits({ error: 0, data: { list: [
    { room_id: '7', nickname: 'C', show_status: '1', visit_time: 1765000000 },
  ], has_more: 1 } });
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
```

- [ ] **Step 2: 运行确认失败**

Run: `npx tsc -p tsconfig.electron.json && node --test tests/douyu-follow.test.cjs`
Expected: FAIL（`Cannot find module '../dist-electron/shared/douyu-follow.js'`）

- [ ] **Step 3: 实现 `src/shared/douyu-follow.ts`**

实现要点（签名与测试已定，按下列规则写）：
- 内部 `pick(obj, keys: string[])` 取第一个非空原始值并转 string；`pickNumber` 同理转 number（非有限数返回 undefined）。
- 候选字段名：房间号 `['room_id','roomId','rid','roomid']`；昵称 `['nickname','name','showname','showname_zh']`；标题 `['room_name','roomName','title']`；头像 `['avatar','avatar_url','room_src','roomSrc','owner_avatar']`；分区 `['cate_name','cateName','game_name','gameName','categoryName']`；开播状态 `['show_status','showStatus']`（仅字符串 `'1'` 算开播）；访问时间 `['visit_time','visitTime','visited_at','visitedAt','time']`（`< 1e12` 视为秒乘 1000）；分组号 `['group_id','groupId','gid','id']`；组名 `['group_name','groupName','name','title']`；人数 `['count','member_count','memberCount','follow_count','room_count','total']`。
- `parseDouyuEnvelope(raw)`：非对象 → `{ ok:false, notLoggedIn:false }`；`notLoggedIn = raw.error === -1 || raw.code === -1 || /未登录|未登陆|login/i.test(String(raw.msg ?? ''))`；`ok = !notLoggedIn && (raw.error === undefined || raw.error === 0) && raw.data !== undefined`、`data` 是字符串时 `JSON.parse` 失败则 `ok:false`；`message = typeof raw.msg === 'string' ? raw.msg : undefined`。
- `normalizeSpecialList`：`parseDouyuEnvelope` → 取 `data`；数组或 `data.list`；映射成 `DouyuFollowStreamer`，缺 `roomId` 或 `name` 跳过，按 `roomId` 首次出现去重；可选字段缺失时不写该 key（测试 `deepEqual` 要求无 `roomTitle: undefined` 之类键）。
- `normalizeGroupList`：同上从 `data.list` 取，缺 `gid` 跳过，`memberCount` 缺省 0，按 `gid` 去重。
- `normalizeGroupMembers(raw, limit = 120)`：`data` 为数组或 `data.list`；`hasMore = typeof data.has_more === 'boolean' ? data.has_more : data.has_more != null ? Boolean(Number(data.has_more)) : list.length >= limit`。
- `normalizeRecentVisits`：同解析路径；`hasMore` 同 `has_more` 判定（无显式字段时为 `false`，不按长度猜）。
- `searchStreamers`：`query.trim().toLowerCase()` 为空返回原数组引用；否则对 `name / roomTitle / categoryName / roomId` 做 `includes`。
- `isDouyuFollowCacheFresh(fetchedAt, now)`：`now >= fetchedAt && now - fetchedAt < DOUYU_FOLLOW_CACHE_TTL_MS`。

- [ ] **Step 4: 运行确认通过**

Run: `npx tsc -p tsconfig.electron.json && node --test tests/douyu-follow.test.cjs`
Expected: PASS（7 tests）

- [ ] **Step 5: Commit**

```bash
git add src/shared/douyu-follow.ts tests/douyu-follow.test.cjs
git -c user.name=yangchao commit -m "feat(douyu-follow): 斗鱼关注响应归一化纯函数与单测"
```

---

### Task 2: 主进程取数与缓存服务

**Files:**
- Create: `src/main/douyu-follow.ts`
- Test: `tests/douyu-follow-service.test.cjs`

**Interfaces:**
- Consumes: Task 1 的 `parseDouyuEnvelope`、`normalizeSpecialList`、`normalizeGroupList`、`normalizeGroupMembers`、`normalizeRecentVisits`、`isDouyuFollowCacheFresh`、`DouyuFollowOverview`、`DouyuFollowGroupResult`、`DouyuFollowRecentResult`、`DouyuFollowStreamer`、`DouyuFollowRecent`、`DouyuFollowGroup`
- Produces:
```ts
export const DOUYU_FOLLOW_ERROR = '斗鱼关注加载失败，请稍后重试';
export interface DouyuFollowHttpRequest { url: string; method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; }
export interface DouyuFollowHttpResponse { status: number; body: string; }
export interface DouyuFollowDeps {
  getCookieHeader: () => Promise<string | null>; // null = 未登录
  fetchHttp: (req: DouyuFollowHttpRequest) => Promise<DouyuFollowHttpResponse>;
  now: () => number;
}
export interface DouyuFollowService {
  getOverview(force?: boolean): Promise<DouyuFollowOverview>;
  getGroupMembers(gid: string, page?: number): Promise<DouyuFollowGroupResult>;
  getRecentVisits(page?: number): Promise<DouyuFollowRecentResult>;
}
export const DOUYU_FOLLOW_ENDPOINTS: { special: string; groupList: string; groupMembers: string; recentVisits: string };
export function createDouyuFollowService(deps: DouyuFollowDeps): DouyuFollowService;
```

- [ ] **Step 1: 写失败测试** `tests/douyu-follow-service.test.cjs`

```js
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createDouyuFollowService, DOUYU_FOLLOW_ERROR, DOUYU_FOLLOW_ENDPOINTS } =
  require('../dist-electron/main/douyu-follow.js');

function makeService({ cookie = 'acf_auth=x; acf_uid=1', now: start = 1000, respond } = {}) {
  let now = start;
  const calls = [];
  const service = createDouyuFollowService({
    getCookieHeader: async () => cookie,
    fetchHttp: async (req) => { calls.push(req); return respond ? respond(req) : { status: 200, body: '{"error":0,"data":[]}' }; },
    now: () => now,
  });
  return { service, calls, advance: (ms) => { now += ms; }, get now() { return now; } };
}

const OK_OVERVIEW = (req) => {
  if (req.url === DOUYU_FOLLOW_ENDPOINTS.special) return { status: 200, body: JSON.stringify({ error: 0, data: [{ room_id: '1', nickname: '甲', show_status: '1' }] }) };
  if (req.url === DOUYU_FOLLOW_ENDPOINTS.groupList) return { status: 200, body: JSON.stringify({ error: 0, data: JSON.stringify({ list: [{ group_id: 5, group_name: 'G', count: 2 }] }) }) };
  return { status: 200, body: JSON.stringify({ error: 0, data: { list: [{ room_id: '2', nickname: '乙', visit_time: 1765000000 }], has_more: false } }) };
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
  assert.equal(byUrl[DOUYU_FOLLOW_ENDPOINTS.groupList].body, 'rid=0');
  assert.match(byUrl[DOUYU_FOLLOW_ENDPOINTS.groupList].headers['content-type'], /x-www-form-urlencoded/);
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
    () => { throw new Error('timeout'); },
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
  const { service } = makeService({ respond: () => ({ status: 200, body: JSON.stringify({ code: -1, error: -1, msg: '用户未登陆或token已过期' }) }) });
  const res = await service.getOverview();
  assert.equal(res.ok, false);
  assert.equal(res.loggedIn, false);
});

test('getGroupMembers: offset=120*(page-1)，page 默认 1，缓存按 gid+page，错误映射', async () => {
  const { service, calls } = makeService({ respond: () => ({ status: 200, body: JSON.stringify({ error: 0, data: { list: [{ room_id: '9', nickname: 'Z', show_status: '1' }], has_more: false } }) }) });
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
  const { service, calls } = makeService({ respond: () => ({ status: 200, body: JSON.stringify({ error: 0, data: { list: [{ room_id: '3', nickname: 'W' }], has_more: true } }) }) });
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
```

- [ ] **Step 2: 运行确认失败**

Run: `npx tsc -p tsconfig.electron.json && node --test tests/douyu-follow-service.test.cjs`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `src/main/douyu-follow.ts`**

约定：
- `DOUYU_FOLLOW_ENDPOINTS = { special: 'https://www.douyu.com/wgapi/livenc/liveweb/follow/special', groupList: 'https://www.douyu.com/wgapi/livenc/liveweb/followgroup/listwithspecial', groupMembers: 'https://www.douyu.com/wgapi/livenc/liveweb/follow/listbygroup', recentVisits: 'https://www.douyu.com/wgapi/livenc/liveweb/visitedMoreList' }`；最近访问请求 URL 为 `${recentVisits}?cid1=0&page=${page}`。
- 请求头：`user-agent` 桌面 Chrome UA 常量、`referer: 'https://www.douyu.com/directory/myFollow'`、`accept: 'application/json, text/plain, */*'`、`cookie: cookieHeader`；POST 加 `content-type: application/x-www-form-urlencoded'`。**不实现** `follow/list`。
- `getOverview(force)`：
  - `cookie = await getCookieHeader()`；`cookie == null` → `{ ok:false, loggedIn:false, special:[], groups:[], recent:[], recentHasMore:false }`。
  - 缓存对象 `overviewCache: { cookie, fetchedAt, value } | null`：`!force && cache && cache.cookie === cookie && isDouyuFollowCacheFresh(cache.fetchedAt, now())` 直接返回 `cache.value`。
  - `Promise.all` 三请求（special GET、groupList POST `rid=0`、recentVisits GET `?cid1=0&page=1`）；任一非 200、抛错、或 `parseDouyuEnvelope` 不 ok：若其中**任一**为 `notLoggedIn` → 返回未登录 overview（且 `error` 不设）；否则返回 `{ ok:false, loggedIn:true, error: DOUYU_FOLLOW_ERROR, 其余空 }`，不写缓存。
  - 成功：`special: normalizeSpecialList(specialBody)`、`groups: normalizeGroupList(groupBody)`、`recent/recentHasMore: normalizeRecentVisits(recentBody)`，`{ ok:true, loggedIn:true, ... }`，写缓存。
- `getGroupMembers(gid, page = 1)`：`gid` 为空或非 `/^[\w-]{1,64}$/` → 返回 `{ ok:false, loggedIn:true, error: DOUYU_FOLLOW_ERROR, members:[], hasMore:false }`；`cookie == null` → loggedIn:false 空结果；POST body `gid=<gid>&offset=<120*(page-1)>&sort=0&limit=120`（用 `URLSearchParams` 生成，保证顺序与测试一致：gid, offset, sort, limit）；缓存 `Map<string, { cookie, fetchedAt, value }>` 键 `${gid}:${page}`；错误/未登录同 overview 规则。
- `getRecentVisits(page = 1)`：`page` 小于 1 按 1 处理；GET `${recentVisits}?cid1=0&page=${page}`；缓存 Map 键 `recent:${page}`；成功返回 `{ ok:true, loggedIn:true, ...normalizeRecentVisits(body) }`；未登录/失败规则同 overview（未登录返回 loggedIn:false 空结果；失败返回 `{ ok:false, loggedIn:true, error: DOUYU_FOLLOW_ERROR, recent:[], hasMore:false }`，不写缓存）。
- 每次调用都重新读 `getCookieHeader()`（Cookie 变了就自动失效缓存，靠 cache.cookie 比较）。

- [ ] **Step 4: 运行确认通过**

Run: `npx tsc -p tsconfig.electron.json && node --test tests/douyu-follow-service.test.cjs`
Expected: PASS（7 tests）

- [ ] **Step 5: Commit**

```bash
git add src/main/douyu-follow.ts tests/douyu-follow-service.test.cjs
git -c user.name=yangchao commit -m "feat(douyu-follow): 主进程取数服务、60s 缓存与单测"
```

---

### Task 3: IPC / preload / 类型接线

**Files:**
- Modify: `src/shared/types.ts`（`LiveHubAPI` 接口内，约 831 行起）
- Modify: `src/main/preload.ts`（`const api: LiveHubAPI = { ... }` 内）
- Modify: `src/main/main.ts`（import 区；`computeAuthStatus` 附近建服务；`livehub:get-auth-status` handler 后注册两个 handler）
- Test: `tests/douyu-follow-wiring.test.cjs`

**Interfaces:**
- Consumes: Task 2 的 `createDouyuFollowService`、`DouyuFollowService`、`DouyuFollowHttpRequest`；Task 1 的 `DouyuFollowOverview`、`DouyuFollowGroupResult`
- Produces: `LiveHubAPI.getDouyuFollowOverview(force?: boolean): Promise<DouyuFollowOverview>`、`LiveHubAPI.getDouyuFollowGroup(gid: string, page?: number): Promise<DouyuFollowGroupResult>`、`LiveHubAPI.getDouyuFollowRecent(page?: number): Promise<DouyuFollowRecentResult>`；IPC 通道 `livehub:douyu-follow-overview`、`livehub:douyu-follow-group`、`livehub:douyu-follow-recent`

- [ ] **Step 1: 写失败测试** `tests/douyu-follow-wiring.test.cjs`（源码正则护栏，沿用 `tests/sidebar-dot.test.cjs` 的读文件断言风格）

```js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('LiveHubAPI 声明三个斗鱼关注方法', () => {
  const types = read('src/shared/types.ts');
  assert.match(types, /getDouyuFollowOverview:\s*\(force\?:\s*boolean\)\s*=>\s*Promise<DouyuFollowOverview>/);
  assert.match(types, /getDouyuFollowGroup:\s*\(gid:\s*string,\s*page\?:\s*number\)\s*=>\s*Promise<DouyuFollowGroupResult>/);
  assert.match(types, /getDouyuFollowRecent:\s*\(page\?:\s*number\)\s*=>\s*Promise<DouyuFollowRecentResult>/);
});

test('preload 经 ipcRenderer.invoke 暴露三个通道', () => {
  const preload = read('src/main/preload.ts');
  assert.match(preload, /getDouyuFollowOverview:\s*\(force\?\)\s*=>\s*ipcRenderer\.invoke\('livehub:douyu-follow-overview',\s*force\)/);
  assert.match(preload, /getDouyuFollowGroup:\s*\(gid,\s*page\?\)\s*=>\s*ipcRenderer\.invoke\('livehub:douyu-follow-group',\s*gid,\s*page\)/);
  assert.match(preload, /getDouyuFollowRecent:\s*\(page\?\)\s*=>\s*ipcRenderer\.invoke\('livehub:douyu-follow-recent',\s*page\)/);
});

test('main 用受限 HTTP 与持久化会话 cookie 构建服务并注册 handler', () => {
  const main = read('src/main/main.ts');
  assert.match(main, /createDouyuFollowService\(/);
  assert.match(main, /requestRestrictedHttp\(req\.url,/);
  assert.match(main, /livehub:douyu-follow-overview/);
  assert.match(main, /livehub:douyu-follow-group/);
  assert.match(main, /livehub:douyu-follow-recent/);
  assert.match(main, /acf_auth/);
  // 绝不能调用全量关注接口（全仓库业务代码检查）
  for (const rel of ['src/main/douyu-follow.ts', 'src/shared/douyu-follow.ts', 'src/main/main.ts']) {
    assert.doesNotMatch(read(rel), /follow\/list(?!bygroup)/, rel + ' 不得引用全量关注接口');
  }
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/douyu-follow-wiring.test.cjs`
Expected: FAIL（断言不匹配）

- [ ] **Step 3: 接线实现**

1. `src/shared/types.ts`：顶部加 `import type { DouyuFollowGroupResult, DouyuFollowOverview, DouyuFollowRecentResult } from './douyu-follow';`，`LiveHubAPI` 里加上述三个方法签名。
2. `src/main/preload.ts`：在 `api` 对象里加：
```ts
getDouyuFollowOverview: (force?: boolean) => ipcRenderer.invoke('livehub:douyu-follow-overview', force),
getDouyuFollowGroup: (gid: string, page?: number) => ipcRenderer.invoke('livehub:douyu-follow-group', gid, page),
getDouyuFollowRecent: (page?: number) => ipcRenderer.invoke('livehub:douyu-follow-recent', page),
```
3. `src/main/main.ts`：
```ts
const douyuFollowService = createDouyuFollowService({
  getCookieHeader: async () => {
    const cookies = await session.fromPartition(LIVEHUB_PARTITION).cookies.get({ url: 'https://www.douyu.com' });
    if (!cookies.some((c) => (c.name === 'acf_auth' || c.name === 'dy_auth') && Boolean(c.value))) return null;
    return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  },
  fetchHttp: async (req: DouyuFollowHttpRequest) => {
    const { response } = await requestRestrictedHttp(req.url, { method: req.method, headers: req.headers, body: req.body }, { timeoutMs: 8000 });
    return { status: response.status, body: await response.text() };
  },
  now: () => Date.now(),
});
```
放在 `computeAuthStatus` 定义附近（模块作用域，`session` 已 import；避免放进只在 ready 后执行的块里，若 `session` 在 app ready 前不可用——`getCookieHeader` 只在调用时执行，所以模块顶层创建安全）。
注意：`src/main/douyu-follow.ts`、`src/shared/douyu-follow.ts`、`src/main/main.ts` 的注释里也不要写出全量关注接口的路径字符串（护栏正则按字面匹配）。
在 `ipcMain.handle('livehub:get-auth-status', ...)` 之后注册：
```ts
ipcMain.handle('livehub:douyu-follow-overview', (_event, force?: boolean) => douyuFollowService.getOverview(Boolean(force)));
ipcMain.handle('livehub:douyu-follow-group', (_event, gid: string, page?: number) => douyuFollowService.getGroupMembers(String(gid ?? ''), typeof page === 'number' && page >= 1 ? Math.floor(page) : 1));
ipcMain.handle('livehub:douyu-follow-recent', (_event, page?: number) => douyuFollowService.getRecentVisits(typeof page === 'number' && page >= 1 ? Math.floor(page) : 1));
```

- [ ] **Step 4: 类型检查 + 测试**

Run: `npx tsc --noEmit && npx tsc -p tsconfig.electron.json && node --test tests/douyu-follow-wiring.test.cjs`
Expected: PASS（3 tests），两边 tsc 无错

- [ ] **Step 5: Commit**

```bash
git add src/shared/types.ts src/main/preload.ts src/main/main.ts tests/douyu-follow-wiring.test.cjs
git -c user.name=yangchao commit -m "feat(douyu-follow): IPC 与 preload 暴露关注概览和分组接口"
```

---

### Task 4: 渲染层面板与侧栏切换条 / App 接线

**Files:**
- Create: `src/renderer/components/DouyuFollowPanel.tsx`
- Modify: `src/renderer/components/Sidebar.tsx`（新增 `sidebarMode` state 与切换条；local 专属区块按 mode 条件渲染；douyu 模式挂载 `DouyuFollowPanel`；props 加 `onOpenDouyuStreamer`）
- Modify: `src/renderer/App.tsx`（`<Sidebar ... />` 传 `onOpenDouyuStreamer`）
- Modify: `src/renderer/styles/sidebar.css`（样式）
- Test: `tests/douyu-follow-wiring.test.cjs`（追加护栏）

**Interfaces:**
- Consumes: Task 3 的 `window.livehub.getDouyuFollowOverview(force?)` / `getDouyuFollowGroup(gid, page?)` / `getDouyuFollowRecent(page?)`；Task 1 的 `DouyuFollowOverview`、`DouyuFollowGroupResult`、`DouyuFollowRecentResult`、`DouyuFollowStreamer`、`DouyuFollowRecent`、`searchStreamers`；Sidebar 现有 `authStatus: AuthStatusMap`、`searchQuery: string`、`onLoginPlatform(platform)`；App 现有 `openUnbookmarkedStreamerSmart(item: { platform: PlatformId; roomId: string; url: string; displayName: string })`
- Produces: `export function DouyuFollowPanel(props: DouyuFollowPanelProps): JSX.Element`；`SidebarProps.onOpenDouyuStreamer: (item: DouyuFollowStreamer) => void`；Sidebar 切换条 DOM：`.sidebar-mode-switch` / `.sidebar-mode-btn`

- [ ] **Step 1: 追加失败护栏测试**（`tests/douyu-follow-wiring.test.cjs`）

```js
test('Sidebar 有 本地收藏/斗鱼关注 切换条，并按模式二选一渲染', () => {
  const sidebar = read('src/renderer/components/Sidebar.tsx');
  assert.match(sidebar, /import \{ DouyuFollowPanel \} from '\.\/DouyuFollowPanel'/);
  assert.match(sidebar, /本地收藏/);
  assert.match(sidebar, /斗鱼关注/);
  assert.match(sidebar, /sidebar-mode-switch/);
  assert.match(sidebar, /useState<'local' \| 'douyu'>\('local'\)/);
  assert.match(sidebar, /sidebarMode === 'local' &&/);
  assert.match(sidebar, /sidebarMode === 'douyu' && [\s\S]{0,80}<DouyuFollowPanel/);
});

test('Sidebar 传给 DouyuFollowPanel 的登录态、搜索词与回调', () => {
  const sidebar = read('src/renderer/components/Sidebar.tsx');
  assert.match(sidebar, /<DouyuFollowPanel[\s\S]*?loggedIn=\{Boolean\(authStatus\.douyu\?\.loggedIn\)\}/);
  assert.match(sidebar, /<DouyuFollowPanel[\s\S]*?searchQuery=\{searchQuery\}/);
  assert.match(sidebar, /<DouyuFollowPanel[\s\S]*?onLogin=\{\(\) => onLoginPlatform\('douyu'\)\}/);
  assert.match(sidebar, /<DouyuFollowPanel[\s\S]*?onOpenStreamer=\{onOpenDouyuStreamer\}/);
});

test('App 用原生直播间路径打开斗鱼关注主播（未收藏，不写本地库）', () => {
  const app = read('src/renderer/App.tsx');
  assert.match(app, /onOpenDouyuStreamer=\{\(item\)\s*=>/);
  assert.match(app, /openUnbookmarkedStreamerSmart\(\{\s*platform: 'douyu',\s*roomId: item\.roomId,\s*url: `https:\/\/www\.douyu\.com\/\$\{item\.roomId\}`,/);
  assert.doesNotMatch(app, /onOpenDouyuStreamer=[\s\S]{0,400}?addChannel/);
});

test('面板：未登录占位、三段文案、空态、搜索过滤、无折叠状态', () => {
  const panel = read('src/renderer/components/DouyuFollowPanel.tsx');
  assert.match(panel, /登录斗鱼后查看关注列表/);
  assert.match(panel, /特别关注/);
  assert.match(panel, /最近访问/);
  assert.match(panel, /没有匹配的斗鱼关注/);
  assert.match(panel, /searchStreamers\(/);
  assert.doesNotMatch(panel, /localStorage/);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/douyu-follow-wiring.test.cjs`
Expected: FAIL（找不到组件/文件）

- [ ] **Step 3: 实现 `src/renderer/components/DouyuFollowPanel.tsx`**

```ts
interface DouyuFollowPanelProps {
  loggedIn: boolean;
  searchQuery: string;
  onLogin: () => void;
  onOpenStreamer: (item: DouyuFollowStreamer) => void;
}
```
- 状态：`loading`；`overview: DouyuFollowOverview | null`；`expandedGroups: Record<string, boolean>`（默认空 = 全部收起）；`groupMembers: Record<string, DouyuFollowGroupResult>`；`groupLoading: string | null`；`recentPage: number`（初始 1）；`recentExtra: DouyuFollowRecent[]`；`recentHasMore: boolean`；`recentLoading: boolean`；`recentError: string | null`。不使用 localStorage（切换由 Sidebar 负责，组件切走即卸载）。
- 拉取：`load(force = false)`：`setLoading(true)` → `window.livehub.getDouyuFollowOverview(force)` → 成功：`setOverview(res)`、`setRecentPage(1)`、`setRecentExtra([])`、`setRecentHasMore(res.recentHasMore)`、`setRecentError(null)`；抛错：`setOverview({ ok:false, loggedIn:true, error:'斗鱼关注加载失败，请稍后重试', special:[], groups:[], recent:[], recentHasMore:false })`；`finally setLoading(false)`。`useEffect(() => { if (loggedIn) void load(false); }, [loggedIn])`（挂载即视图被切到斗鱼关注）。
- 标题行：`<div className="douyu-follow-header"><span>斗鱼关注</span><button className={\`status-refresh-btn ${loading ? 'spinning' : ''}\`} disabled={loading} onClick={() => void load(true)} title="刷新斗鱼关注"><RefreshCw size={13} /></button></div>`。
- `!loggedIn`：`<div className="douyu-follow-placeholder">登录斗鱼后查看关注列表 <button type="button" onClick={onLogin}>登录斗鱼</button></div>`，不渲染分段、不发请求。
- 已登录且 `overview?.ok === false && overview.error`：`<div className="douyu-follow-error">{overview.error} <button type="button" onClick={() => void load(true)}>重试</button></div>`。
- 已登录且 `overview?.ok`：
  - 过滤：`const q = searchQuery`；`special = searchStreamers(overview.special, q)`；`recentAll = [...overview.recent, ...recentExtra]`、`recent = searchStreamers(recentAll, q)`；分组按 `group.name.toLowerCase().includes(q.trim().toLowerCase())` 过滤（空串全显示）。
  - 三段顺序固定：`特别关注` → `分组` → `最近访问`；每段 `<div className="douyu-follow-section">` + `<div className="douyu-follow-section-title">…</div>`；某段为空时仍渲染标题 + 一行不显示或仅显示标题（实现取：标题后不渲染行，整段若为空则不渲染该段）。
  - 主播行（`<button className="douyu-follow-row" onClick={() => onOpenStreamer(item)} title={item.roomTitle ?? item.name}>`）：`<span className={\`live-dot ${item.isLive ? 'live' : 'offline'}\`} />` + `<span className="douyu-follow-name">{item.name}</span>` + 有 `categoryName` 时 `<span className="douyu-follow-cat">{item.categoryName}</span>`。
  - 分组行：`<button className="douyu-follow-group-row" aria-expanded={Boolean(expandedGroups[gid])}>` 显示 `ChevronRight`/`ChevronDown` 图标 + 组名 + `（{group.memberCount}）`；点击：切换 `expandedGroups[gid]`，若即将展开且 `!groupMembers[gid]` → `setGroupLoading(gid)`，调 `window.livehub.getDouyuFollowGroup(gid, 1)` 存入 `groupMembers[gid]`（失败存 `{ ok:false, loggedIn:true, error:'斗鱼关注加载失败，请稍后重试', members:[], hasMore:false }`）；展开且成员已加载时在组行下渲染成员（同主播行），成员为空且出错时显示 `.douyu-follow-error` 文案；加载中显示小号「加载中…」。
  - 空态：`overview.special.length === 0 && overview.groups.length === 0 && recentAll.length === 0` 之外，过滤后三段都空且 `searchQuery.trim()` 非空 → `<div className="douyu-follow-empty">没有匹配的斗鱼关注</div>`。
  - 最近访问分页：`recentHasMore` 为真时显示 `<button className="douyu-follow-more" disabled={recentLoading} onClick={loadMoreRecent}>加载更多</button>`；`loadMoreRecent`：`next = recentPage + 1`，调 `window.livehub.getDouyuFollowRecent(next)`；成功 → `setRecentExtra(prev => [...prev, ...res.recent])`、`setRecentPage(next)`、`setRecentHasMore(res.hasMore)`；失败 → 保留列表并 `setRecentError('斗鱼关注加载失败，请稍后重试')`（在按钮附近显示 `.douyu-follow-error` 文案）。

- [ ] **Step 4: 接进 `Sidebar.tsx` 与 `App.tsx`，写样式**

- `Sidebar.tsx`：
  - import `DouyuFollowPanel` 与 `type { DouyuFollowStreamer } from '../../shared/douyu-follow'`（必要时补 `ChevronRight` 等 lucide 图标在组件内引入）；`SidebarProps` 加 `onOpenDouyuStreamer: (item: DouyuFollowStreamer) => void;`，函数参数解构加上。
  - 组件内加 `const [sidebarMode, setSidebarMode] = useState<'local' | 'douyu'>('local');`。
  - 在 `.search-field` 这个 div 之后、`<div className="group-tabs">` 之前插入切换条：
```tsx
<div className="sidebar-mode-switch" role="tablist" aria-label="侧栏视图">
  <button type="button" role="tab" aria-selected={sidebarMode === 'local'} className={`sidebar-mode-btn ${sidebarMode === 'local' ? 'active' : ''}`} onClick={() => setSidebarMode('local')}>本地收藏</button>
  <button type="button" role="tab" aria-selected={sidebarMode === 'douyu'} className={`sidebar-mode-btn ${sidebarMode === 'douyu' ? 'active' : ''}`} onClick={() => setSidebarMode('douyu')}>斗鱼关注</button>
</div>
```
  - 把 `.filter-section` 里属于本地收藏的部分（`.group-tabs` 起到 filter-section 结束前的全部内容）包成 `{sidebarMode === 'local' && (<>…</>)}`。
  - 把 `<div className="channel-list">…（到该块的闭合 </div>）` 包成 `{sidebarMode === 'local' && (…)}`；紧随其后加：
```tsx
{sidebarMode === 'douyu' && (
  <DouyuFollowPanel
    loggedIn={Boolean(authStatus.douyu?.loggedIn)}
    searchQuery={searchQuery}
    onLogin={() => onLoginPlatform('douyu')}
    onOpenStreamer={onOpenDouyuStreamer}
  />
)}
```
- `App.tsx`：`<Sidebar` 上传：
```tsx
onOpenDouyuStreamer={(item) =>
  openUnbookmarkedStreamerSmart({
    platform: 'douyu',
    roomId: item.roomId,
    url: `https://www.douyu.com/${item.roomId}`,
    displayName: item.name,
  })
}
```
- `sidebar.css` 末尾追加：
  - `.sidebar-mode-switch`：`display:flex; gap:4px; padding:2px; border-radius:8px; background: var(--surface-2); margin-top:8px;`（变量名以该文件现用为准）
  - `.sidebar-mode-btn`：`flex:1; padding:5px 8px; border:none; background:transparent; color: var(--text-muted); border-radius:6px; font-size:12px; cursor:pointer;`；`.sidebar-mode-btn.active`：`background: var(--accent); color:#fff;`（或该文件现有选中态配色）
  - `.douyu-follow-panel`：`flex:1; min-height:0; overflow-y:auto; padding:8px 10px; display:flex; flex-direction:column; gap:6px;`
  - `.douyu-follow-header`：`display:flex; align-items:center; justify-content:space-between; font-weight:600; font-size:12px;`
  - `.douyu-follow-section-title`：`font-size:11px; color: var(--text-muted); margin:8px 0 4px;`
  - `.douyu-follow-row`：`display:flex; align-items:center; gap:8px; width:100%; text-align:left; border:none; background:transparent; padding:5px 6px; border-radius:6px; cursor:pointer; color:inherit; font-size:13px;` hover 用现有变量；`.douyu-follow-name` 单行省略；`.douyu-follow-cat` 小号灰字靠右。
  - `.douyu-follow-group-row` 同 row 但字体 12px、含图标；`.douyu-follow-placeholder/.douyu-follow-error/.douyu-follow-empty/.douyu-follow-more` 小号灰字样式。

- [ ] **Step 5: 类型检查、构建与测试**

Run: `npx tsc --noEmit && npx tsc -p tsconfig.electron.json && npx vite build && node --test tests/*.test.cjs`
Expected: tsc 无错，vite build 成功，测试全过（325 + 21 新测试）

- [ ] **Step 6: Commit**

```bash
git add src/renderer/components/DouyuFollowPanel.tsx src/renderer/components/Sidebar.tsx src/renderer/App.tsx src/renderer/styles/sidebar.css tests/douyu-follow-wiring.test.cjs
git -c user.name=yangchao commit -m "feat(douyu-follow): 侧栏本地收藏/斗鱼关注切换与关注面板"
```

---

### Task 5: 真实 Electron + CDP 验证与脚本留档

**Files:**
- Create: `scripts/test-douyu-follow-ui.mjs`
- Modify: `docs/superpowers/specs/2026-12-16-douyu-follow-sidebar-design.md` §8（把实测到的接口字段/行为补记，若与候选字段不同则同步 Task 1 归一化并在测试中加断言）

**Interfaces:**
- Consumes: Task 4 的 DOM 类名（`.sidebar-mode-switch`、`.sidebar-mode-btn`、`.douyu-follow-panel`、`.douyu-follow-header`、`.douyu-follow-row`、`.douyu-follow-placeholder`、`.douyu-follow-section-title`）；既有 CDP 脚本写法（参考 `scripts/test-sidebar-dot-ui.mjs`：`./node_modules/electron/dist/Electron.app/Contents/MacOS/Electron . --user-data-dir=/tmp/yourown-live-<name> --remote-debugging-port=9334`，CDP 目标取 `type==='page' && url.includes('dist/index.html')`）
- Produces: 可重复运行的 `node scripts/test-douyu-follow-ui.mjs`

- [ ] **Step 1: 写 CDP 脚本**（两段验证）

1. **未登录态**（全新 profile `/tmp/yourown-live-douyu-follow`，用新的目录名避免残留）：启动 app → 打开宿主页 → 断言默认 `.channel-list` 可见且 `.douyu-follow-panel` 不存在 → 点击切换条「斗鱼关注」→ 断言 `.douyu-follow-panel` 存在、`.douyu-follow-placeholder` 文案含「登录斗鱼后查看关注列表」、且页面未出现 `.douyu-follow-error` → 点回「本地收藏」断言 `.channel-list` 恢复；截图/退出。
2. **已登录态**：若本机存在默认 profile（Electron 应用 userData 下带 Cookies 的目录，先 `ls` 定位，例如 `~/Library/Application Support/yourown-live` 或 `YourOwn Live`），**复制**（`cp -R`，不得改动原目录）到 `/tmp/yourown-live-douyu-follow-auth`，以 `--user-data-dir=/tmp/yourown-live-douyu-follow-auth` 启动 → 点切换条「斗鱼关注」→ 断言出现三个 `.douyu-follow-section-title`（特别关注 / 分组 / 最近访问）或错误行；点一个 `.douyu-follow-row` → 断言 `settings.panes` 中对应槽位出现 `platform === 'douyu'` 的分屏且 `channelId` 为空（未入本地库），且频道列表长度未变。若本机没有已登录 profile，记录「需人工登录验证」并把脚本第二段保留为可选，报告里写明。

- [ ] **Step 2: 跑脚本并确认**

Run: `npx vite build && npx tsc -p tsconfig.electron.json && node scripts/test-douyu-follow-ui.mjs`
Expected: 未登录段 PASS；已登录段 PASS 或明确记录无法验证原因。若实测接口字段与 Task 1 候选不同，把实测 JSON 片段补进测试夹具并修正 `src/shared/douyu-follow.ts`，重跑 `node --test tests/*.test.cjs` 全过。

- [ ] **Step 3: 更新设计文档 §8 实测记录**

把 §8 风险点 1–6 改成「已实测」结论（实际字段、是否需要额外参数、是否有限流现象）；未验证到的保留为待验证。

- [ ] **Step 4: Commit**

```bash
git add scripts/test-douyu-follow-ui.mjs docs/superpowers/specs/2026-12-16-douyu-follow-sidebar-design.md
git -c user.name=yangchao commit -m "test(douyu-follow): 真实 app CDP 验证脚本与实测记录"
```