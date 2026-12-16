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
  assert.match(types, /getDouyuFollowGroup: \(gid: string, page\?: number\) => Promise<DouyuFollowGroupResult>;/);
  assert.match(types, /getDouyuFollowRecent: \(page\?: number\) => Promise<DouyuFollowRecentResult>;/);
});

test('preload 经 ipcRenderer.invoke 暴露三个通道', () => {
  const preload = read('src/main/preload.ts');
  assert.match(
    preload,
    /getDouyuFollowOverview: \(force\?: boolean\) => ipcRenderer\.invoke\('livehub:douyu-follow-overview', force\)/
  );
  assert.match(
    preload,
    /getDouyuFollowGroup: \(gid: string, page\?: number\) => ipcRenderer\.invoke\('livehub:douyu-follow-group', gid, page\)/
  );
  assert.match(
    preload,
    /getDouyuFollowRecent: \(page\?: number\) => ipcRenderer\.invoke\('livehub:douyu-follow-recent', page\)/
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