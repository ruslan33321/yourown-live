# 侧栏「斗鱼关注」块 — 设计文档

> 日期：2026-12-16
> 分支：feat/pane-identity
> 来源：用户原话（spec）——「只在侧栏多一块『斗鱼关注』专门列出来看，也想把那些我想点击的变成我们现在的这种直播间打开，而不是网页的那种点击」；「不想拉取所有关注，因为关注的人比较多、好多并不看，只看常访问的那些、特别关注的那些、还有分组里面的」。

## 1. 意图与为什么

用户在斗鱼关注了很多人，其中绝大多数不看，逐个取消又麻烦。斗鱼自己的关注页把这些人拆成「特别关注 / 分组 / 最近访问」来应对这个问题，但本应用里完全看不到这些数据——侧栏的「主播管理栏」只是本地库（`PersistedState.channels`），要手动一个个人加。

希望在侧栏多一块只读的「斗鱼关注」，只列**特别关注、自己设的分组、最近访问**这三类；在其中点任何一个主播，用本应用现有的直播间方式原生打开（斗鱼直连流 + 弹幕），而不是打开网页。

## 2. 目标 / 非目标 / 反目标

**目标**
- 侧栏顶部出现两段切换条「本地收藏 | 斗鱼关注」：选「本地收藏」时侧栏与现在完全一致，选「斗鱼关注」时整块显示斗鱼关注，两者各占满侧栏剩余高度、不同屏混排
- 斗鱼关注视图内分三段：特别关注、分组（每个分组可展开）、最近访问
- 点击任意主播 → 原生直播间分屏打开（与「看播排行」里点开未收藏主播同一条路径），不写入本地频道库
- 未登录斗鱼时给出明确提示，可一键进入现有登录流程

**非目标**
- 不做关注 / 取消关注 / 建组 / 改组 / 特别关注开关（只读）
- 不调用全量关注接口 `follow/list`，不展示「全部关注」
- 不接其它平台（虎牙 / B 站 / 抖音 / 小红书）
- 不自动把斗鱼关注的主播加入本地频道库
- 不改本地频道列表的排序、分组、开播筛选逻辑

**反目标**
- 用隐藏 webview 抠斗鱼关注页 DOM（脆、且违背「不走网页」的要求）
- 把斗鱼关注的人一次性全部拉下来缓存（用户明确不要）
- 让侧栏变卡：任何列表请求都要有缓存与懒加载，不阻塞本地列表渲染

## 3. 用户已确认的决策

| 决策点 | 选择 |
| --- | --- |
| 形态 | 侧栏顶部两段切换条「本地收藏 / 斗鱼关注」（替代早先的『独立可折叠块』——折叠块放在本地列表上方会把本地列表挤到下面，用户否决） |
| 数据范围 | 仅特别关注 / 分组 / 最近访问；**不拉全量关注** |
| 交互 | 点主播 → 原生直播间打开，不入本地库 |
| 读写 | 只读；改关注、分组去斗鱼网页 |
| 数据来源 | 斗鱼关注页自身用的几个接口，借助应用已登录的斗鱼 Cookie |
| 搜索 | 不另加输入框，复用侧栏顶部搜索框，过滤当前选中的那一块 |
| 初始状态 | 每次打开侧栏默认选中「本地收藏」；斗鱼关注内分组默认全部收起，点开才拉成员 |
| 未登录 | 块仍占位显示「登录斗鱼后查看关注列表」+ 现有登录按钮 |
| 最近访问 | 只显示第一页；接口给出翻页信息才出「加载更多」，不主动全拉；首屏默认展示前 30 条，「展开更多」每次 +30，搜索时不截断 |
| 刷新 | 斗鱼关注视图标题行自带刷新 + 60s 缓存 + 切到该视图/登录变化时自动拉；不并入侧栏「刷新开播状态」 |
| 其他平台 | 本期只做斗鱼；切换条按「项数组」实现，后续接虎牙/B站/抖音/小红书只需加项与各自 service |

## 4. 现状与约束

- 侧栏组件 `Sidebar.tsx` 是受控组件，数据来自 App；但组件内已有直接调 `window.livehub.*` 的先例（`resolveLiveInput`）。本次新增块自管自己的数据请求。
- 斗鱼登录态在 `session.fromPartition('persist:livehub')`（`LIVEHUB_PARTITION`）里，关键 Cookie：`acf_auth`、`dy_auth`、`acf_uid`、`acf_username`。`computeAuthStatus()`（main.ts）已经在判断斗鱼是否已登录。
- 主进程对外请求已有统一入口 `requestRestrictedHttp`（`src/main/restricted-http.ts`）：域名白名单已含 `www.douyu.com`；只对首跳带 Cookie，重定向会剥掉 `cookie/referer` 等敏感头；拒绝私网地址。新请求应走它，而不是裸 `fetch`。
- 渲染层不能碰 Cookie；只接收主进程归一化后的主播数据。
- 打开未收藏主播的现有函数：`openUnbookmarkedStreamerSmart`（App.tsx 约 978 行）——按 url / 房间号找已有分屏，否则选空槽位或当前槽位 `loadUrlInPane(slot, url, displayName, null, 'douyu')`，`LivePane` 对 `douyu` 平台走直连流 + 弹幕。与看播排行里点开主播是同一路径。
- 打开的分屏是「未收藏」状态：`channelId` 为空，与现有「看播排行点开」一致。
- 仓库约定：删文件禁止；UI 改动必须有真实 app + CDP 验证；单测放 `tests/*.test.cjs`，通过 `dist-electron/shared/*.js` 引共享纯函数。

## 5. 方案

### 5.1 数据接口（来自斗鱼关注页脚本，2026-12-16 核实路径）

均需登录 Cookie；请求头带桌面 UA + `Referer: https://www.douyu.com/directory/myFollow`；返回统一是 `{ error/code, data, msg }` 形状（**字段名以实测为准**，见 §8）。

| 数据 | 方法 / 路径 | 参数 |
| --- | --- | --- |
| 特别关注 | `GET /wgapi/livenc/liveweb/follow/special` | 无 |
| 分组列表 | `POST /wgapi/livenc/liveweb/followgroup/list` | 表单 `{}` |
| 分组内主播 | `POST /wgapi/livenc/liveweb/follow/listbygroup` | 表单 `gid`, `offset`（=120×(page-1)）, `sort`, `limit=120` |
| 最近访问 | `GET /wgapi/livenc/liveweb/visitedMoreList` | `cid1=0`, `page=1` |

注意：分组列表的最初候选 `followgroup/listwithspecial`（`rid=0`）实测返回 `{"error":1009200001,"msg":"非法参数"}`，已改用 `followgroup/list`。返回形态不统一：`follow/special` 的 `data` 数组元素是 JSON 字符串（页面用 `GSON.parse`），`followgroup/list` 与 `listbygroup` 的 `data` 元素是对象（字段 `gid` / `groupName` 等），`visitedMoreList` 的 `data` 是对象；归一化函数兼容字符串与对象两种形态。

**不调用** `follow/list`（全量关注）。

### 5.2 共享归一化层 `src/shared/douyu-follow.ts`（纯函数，可单测）

```ts
export interface DouyuFollowStreamer {
  roomId: string;
  name: string;            // 主播昵称
  roomTitle?: string;      // 直播间标题（有则带上）
  isLive: boolean;         // show_status === '1'
  avatar?: string;
  categoryName?: string;   // 分区名（有则展示/搜索）
}
export interface DouyuFollowGroup {
  gid: string;
  name: string;
  memberCount: number;
}
export interface DouyuFollowRecent extends DouyuFollowStreamer {
  visitedAt?: number;      // 接口若给出访问时间（秒/毫秒统一成毫秒）
}
export interface DouyuFollowOverview {
  ok: boolean;
  loggedIn: boolean;
  error?: string;          // 给用户看的短文案
  special: DouyuFollowStreamer[];
  groups: DouyuFollowGroup[];
  recent: DouyuFollowRecent[];
}
```

导出：`normalizeSpecialList(raw)`、`normalizeGroupList(raw)`、`normalizeGroupMembers(raw, limit?)` → `{ members, hasMore }`、`normalizeRecentVisits(raw)` → `{ recent, hasMore }`、`parseDouyuEnvelope(raw)`（兼容字符串化 JSON，`error` 与 `code` 均校验）、`searchStreamers(list, query)`、`isDouyuFollowCacheFresh(fetchedAt, now)`、常量 `DOUYU_FOLLOW_CACHE_TTL_MS` / `DOUYU_FOLLOW_ERROR`。`DouyuFollowOverview` 另带 `recentHasMore: boolean`，分组与最近访问结果分别为 `DouyuFollowGroupResult` / `DouyuFollowRecentResult`。全部容错：缺字段跳过该条、坏 JSON 返回空数组而不是抛错。

### 5.3 主进程 `src/main/douyu-follow.ts`

- `fetchDouyuFollowOverview(session)`：读 `session.fromPartition(LIVEHUB_PARTITION).cookies.get({ url: 'https://www.douyu.com' })`；没有 `acf_auth`/`dy_auth` → `{ ok: false, loggedIn: false }`；否则并发请求 special + listwithspecial + visitedMoreList → 归一化。
- `fetchDouyuFollowGroup(session, gid, page)`：按需拉某个分组的一页成员（`limit=120`，默认第一页）。
- 请求走 `requestRestrictedHttp`；超时 8s；失败返回 `{ ok:false, error:'斗鱼关注加载失败，请稍后重试' }`，不抛到 IPC 层。
- 进程内短缓存：overview 60s TTL（按 session 单实例 + 账号 uid 变了就失效）；分组按 `gid` 缓存 60s。分组在面板里**每次展开都传 `force=true`** 绕过缓存，保证开播状态和排序是点击当下最新的；不做定时轮询。
- IPC（在 main.ts 注册，与其他 `livehub:*` 同处）：
  - `livehub:douyu-follow-overview` → `DouyuFollowOverview`
  - `livehub:douyu-follow-group`（gid, page?）→ `{ ok, loggedIn, members: DouyuFollowStreamer[], hasMore: boolean, error? }`
  - `livehub:douyu-follow-recent`（page?）→ `{ ok, loggedIn, recent: DouyuFollowRecent[], hasMore: boolean, error? }`（「最近访问 · 加载更多」用）
- preload 暴露：`getDouyuFollowOverview(force?)`、`getDouyuFollowGroup(gid, page?)`、`getDouyuFollowRecent(page?)`；`LiveHubAPI`（`src/shared/types.ts`）补上这三个方法签名。

### 5.4 渲染层 `DouyuFollowPanel.tsx` 与侧栏切换条

侧栏结构（`Sidebar.tsx` 内）：
```
[搜索框]                                  ← 保持现有位置，两种模式共用
[ 本地收藏 | 斗鱼关注 ]                    ← 新增两段切换条（sidebar-mode-switch），状态存 Sidebar 本地 state，默认 'local'
─────────────────────────────
mode === 'local'：原有的一起不动（分组标签、排序/刷新行、.channel-list）
mode === 'douyu'：<DouyuFollowPanel> 占满侧栏剩余高度、内部滚动
```

`DouyuFollowPanel` 内部（自上而下）：
```
┌ 斗鱼关注   [刷新]                       ← 视图标题行（无折叠；切换由上面的切换条负责）
│  特别关注
│   ● 主播A   [分区]                      ← 开播绿点 + 昵称，点击打开
│   ○ 主播B
│  分组
│   ▸ 我的分组1（12）                     ← 点开才拉成员（懒加载）
│   ▾ 我的分组2（5）
│       ● 主播C
│   最近访问
│   ● 主播D
│   ...
└ 加载更多（仅在接口说还有下一页时出现）
```

- 数据自管：组件挂载（即切到「斗鱼关注」且已登录）时调 `window.livehub.getDouyuFollowOverview(false)`；切走即卸载，不清主进程 60s 缓存，再切回命中缓存。刷新按钮强制重拉（`force=true`），保留已展开的分组并强制重拉其成员；不做定时轮询或窗口焦点自动刷新。
- 登录状态由 `authStatus.douyu.loggedIn`（`AuthStatusMap = Record<PlatformId, PlatformAuthInfo>`）决定；未登录（含主进程返回 `overview.loggedIn === false`）显示一行「登录斗鱼后查看关注列表」+ 按钮（调现有 `onLoginPlatform('douyu')`）；登录状态变为已登录时自动拉一次。
- 分组：默认只显示分组名（接口返回人数时附带人数）；每次展开某组都调 `getDouyuFollowGroup(gid, 1, true)` 强制刷新（绕过 60s 缓存，开播状态与排序随接口更新）并替换本地 state；`hasMore` 时底部显示「加载更多」（`page+1`，成员按 roomId 去重）；加载失败显示文案 + 「重试」，失败结果不阻止再次展开重试。
- 最近访问：默认第一页；首屏只展示前 30 条，底部「展开更多（还有 N 条）」每次 +30，搜索时不截断；`recentHasMore` 为真时底部显示「加载更多」，调 `getDouyuFollowRecent(page+1)` 追加并按 roomId 去重；接口不给翻页信息时不显示该按钮、不主动全拉。
- 三段分区标题可点击收起/展开（仅会话内记忆，不写 localStorage）。
- 每项显示：开播圆点（沿用现有 `.live-dot` 风格）+ 昵称；有 roomTitle 则 `title` 提示；接收 Sidebar 传入的 `searchQuery`，在三段做本地过滤（`searchStreamers`）。三段过滤后全空显示「没有匹配的斗鱼关注」。
- 公开 props：`{ loggedIn: boolean; searchQuery: string; onLogin: () => void; onOpenStreamer: (item: DouyuFollowStreamer) => void }`。
- 点击项：调 prop `onOpenStreamer(item)`，组件不关心怎么开。
- 出错：视图内一行短文案 + 「重试」按钮，不弹窗、不影响本地列表。
- 不做折叠记忆 localStorage（切换条状态只在会话内）。

### 5.5 打开直播间

`App.tsx` 给 Sidebar 新增 prop `onOpenDouyuStreamer(item)`，实现直接复用 `openUnbookmarkedStreamerSmart`：

```ts
openUnbookmarkedStreamerSmart({
  platform: 'douyu',
  roomId: item.roomId,
  url: `https://www.douyu.com/${item.roomId}`,
  displayName: item.name,
})
```

—— 已在某分屏开着同一个房间会复用那个分屏；否则用空槽位或当前槽位；`LivePane` 对 douyu 平台走直连流与弹幕。**不**写本地库、不自带 channelId。

### 5.6 样式

新样式放 `src/renderer/styles/sidebar.css`：`.sidebar-mode-switch`（切换条，两段按钮，选中态用 `--accent`）、`.douyu-follow-panel`（flex:1、overflow-y:auto）、`.douyu-follow-header`、`.douyu-follow-section`、`.douyu-follow-section-title`、`.douyu-follow-row`、`.douyu-follow-group-row`、`.douyu-follow-placeholder/.douyu-follow-error/.douyu-follow-empty/.douyu-follow-more`，沿用现有 CSS 变量。

### 5.7 测试

- 单测 `tests/douyu-follow.test.cjs`：归一化函数的正常/缺字段/字符串 JSON/`show_status` 各取值；`searchStreamers`；缓存 TTL 纯函数；连线护栏（Sidebar 有切换条且 local 模式下频道列表照旧、douyu 模式下挂载 `DouyuFollowPanel`；App 把 `openUnbookmarkedStreamerSmart` 传下去；main.ts 注册三个 IPC、preload 暴露三个方法且不把 Cookie 透传到渲染层）。
- 真实 app 验证（CDP 脚本，`scripts/test-douyu-follow-ui.mjs`）：默认显示本地收藏列表；切到斗鱼关注（未登录）显示登录提示且不请求接口；登录态（如本机有登录）显示三段结构、点开某主播产生一个未收藏的斗鱼分屏（直连流而非网页壳）、本地频道数不变；切回本地收藏列表照旧。

## 6. 被否决的方案

- **放在本地列表上方的独立折叠块**（原方案 1）：折叠块会占掉侧栏上半屏，看本地收藏得往下翻，用户否决。
- **接在本地频道列表下面的块**：看斗鱼关注要滚到底部，同样不方便。
- **侧栏顶部两段切换条（选定）**：本地与斗鱼关注各占满侧栏高度、互不挤压；切换一次点击。为以后加其他平台切换项留好位置。
- **隐藏 webview 打开斗鱼关注页抠 DOM**：依赖页面结构、需要常驻渲染进程，且本质还是网页。
- **主进程持久化缓存到磁盘**：没有必要；60s 内存缓存 + 手动刷新足够，避免隐私数据落盘。

## 7. 实现时留给实现者的

- 具体字段名（`room_id` / `nickname` / `room_name` / `show_status` / `avatar` 等）以实测响应为准；归一化函数是新旧字段名都试的字典式取值。
- 视觉细节（间距、圆点大小、折叠箭头图标）。

## 8. 实测记录（2026-12-16，真实登录态）

用真实登录的 `persist:livehub` 会话实测四个接口，并用 `scripts/test-douyu-follow-ui.mjs` 在真实 Electron + CDP 验证：

| 数据 | 实测结论 |
| --- | --- |
| 特别关注 `GET follow/special` | 返回 `{code:0,data:[...]}`；`data` 元素是 **JSON 字符串**（页面用 `GSON.parse`）；当前账号为空数组 |
| 分组列表 | `POST followgroup/listwithspecial` body `rid=0` 返回 `{"error":1009200001,"msg":"非法参数"}`，**不可用**；改用 `POST followgroup/list` body `{}`，返回 `{error:0,data:[...]}`，`data` 元素是对象（字段 `gid` / `groupName` 等），归一化同时兼容 JSON 字符串；当前账号为空数组 |
| 组内主播 `POST follow/listbygroup` | form `gid,offset,sort,limit`；`data` 元素是对象（实测临时分组 3 个主播），归一化同时兼容 JSON 字符串 |
| 最近访问 `GET visitedMoreList?cid1=0&page=1` | 返回 `{error:0,data:{list:[...],nowPage,pageCount,total,limit}}`；`list` 项字段 `room_id`/`nickname`/`room_name`/`game_name`/`show_status`（1=开播）/`room_src`；**无 `has_more`**，用 `nowPage < pageCount` 判断还有下一页；第 1 页 120 条 |

实测数据（该账号）：特别关注 0、分组 0、最近访问 120 条；真实 app 点「斗鱼关注」显示「最近访问」默认前 30 条（「展开更多」每次 +30）、分区标题可收起/展开、无错误；点第一条主播 → 打开 `https://www.douyu.com/100` 斗鱼分屏且 `channelId` 为空、本地收藏数量不变（5 → 5）。另临时创建「测试分组」并加入 3 个主播，真实 app 展开分组看到 3 个主播，验证后已删除该分组。

已修正的代码点：
- 分组接口改为 `followgroup/list` + body `{}`
- 列表元素为 JSON 字符串时自动解析（特别关注 / 分组 / 组内主播 / 最近访问均兼容字符串与对象）
- 分组名字段候选增加 `gname` / `groupName`
- 最近访问 `hasMore` 支持 `has_more` 及 `nowPage < pageCount` / `total` 推导
- 评审修复：分组每次展开强制刷新（绕过 60s 缓存）；分组加载失败可重试、失败结果不阻止再次展开；刷新保留展开分组并强制重拉成员；`overview.loggedIn === false` 显示登录占位；最近访问跨页按 roomId 去重；分组 `hasMore` 支持「加载更多」；`parseDouyuEnvelope` 同时校验 `code` 非 0；force 刷新失败清空 overview 缓存

仍未实测：真实「特别关注」非空时的展示（当前账号为空）；字段按页面脚本解析逻辑与候选键兜底，若实测有偏差需再补候选键。
