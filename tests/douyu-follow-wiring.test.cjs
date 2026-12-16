/**
 * 斗鱼关注接线护栏：确认 IPC / preload / 类型 / 渲染层挂载都连上了，
 * 且业务代码里没有任何地方引用全量关注接口。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('LiveHubAPI 声明三个斗鱼关注方法', () => {
  const types = read('src/shared/types.ts');
  assert.match(types, /getDouyuFollowOverview: \(force\?: boolean\) => Promise<DouyuFollowOverview>;/);
  assert.match(types, /getDouyuFollowGroup: \(gid: string, page\?: number, force\?: boolean\) => Promise<DouyuFollowGroupResult>;/);
  assert.match(types, /getDouyuFollowRecent: \(page\?: number, force\?: boolean\) => Promise<DouyuFollowRecentResult>;/);
});

test('preload 经 ipcRenderer.invoke 暴露三个通道', () => {
  const preload = read('src/main/preload.ts');
  assert.match(
    preload,
    /getDouyuFollowOverview: \(force\?: boolean\) => ipcRenderer\.invoke\('livehub:douyu-follow-overview', force\)/
  );
  assert.match(
    preload,
    /getDouyuFollowGroup: \(gid: string, page\?: number, force\?: boolean\) =>\s*ipcRenderer\.invoke\('livehub:douyu-follow-group', gid, page, force\)/
  );
  assert.match(
    preload,
    /getDouyuFollowRecent: \(page\?: number, force\?: boolean\) =>\s*ipcRenderer\.invoke\('livehub:douyu-follow-recent', page, force\)/
  );
});

test('main 用受限 HTTP 与持久化会话 cookie 构建服务并注册 handler', () => {
  const main = read('src/main/main.ts');
  assert.match(main, /createDouyuFollowService\(/);
  assert.match(main, /requestRestrictedHttp\(\s*req\.url,/);
  assert.match(main, /livehub:douyu-follow-overview/);
  assert.match(main, /livehub:douyu-follow-group/);
  assert.match(main, /livehub:douyu-follow-recent/);
  assert.match(main, /acf_auth/);
  // 绝不能调用全量关注接口（全仓库业务代码检查）
  for (const rel of ['src/main/douyu-follow.ts', 'src/shared/douyu-follow.ts', 'src/main/main.ts']) {
    assert.doesNotMatch(read(rel), /follow\/list(?!bygroup)/, rel + ' 不得引用全量关注接口');
  }
});
test('Sidebar 有 本地收藏/斗鱼关注 切换条，并按模式二选一渲染', () => {
  const sidebar = read('src/renderer/components/Sidebar.tsx');
  assert.match(sidebar, /import \{ DouyuFollowPanel \} from '\.\/DouyuFollowPanel'/);
  assert.match(sidebar, /本地收藏/);
  assert.match(sidebar, /斗鱼关注/);
  assert.match(sidebar, /sidebar-mode-switch/);
  assert.match(sidebar, /useState<SidebarMode>\('local'\)/);
  assert.match(sidebar, /SIDEBAR_MODES\.map\(/);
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
  assert.match(
    app,
    /openUnbookmarkedStreamerSmart\(\{\s*platform: 'douyu',\s*roomId: item\.roomId,\s*url: `https:\/\/www\.douyu\.com\/\$\{item\.roomId\}`,/
  );
  assert.doesNotMatch(app, /onOpenDouyuStreamer=[\s\S]{0,400}?addChannel/);
});

test('面板：未登录占位、三段文案、空态、搜索过滤、折叠状态不落 localStorage', () => {
  const panel = read('src/renderer/components/DouyuFollowPanel.tsx');
  assert.match(panel, /登录斗鱼后查看关注列表/);
  assert.match(panel, /特别关注/);
  assert.match(panel, /最近访问/);
  assert.match(panel, /没有匹配的斗鱼关注/);
  assert.match(panel, /searchStreamers\(/);
  assert.doesNotMatch(panel, /localStorage/);
});
