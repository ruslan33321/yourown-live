# 分屏身份化（Pane Identity）实施计划 —— 已作废

> ⚠️ **本计划已被取代，不要照它实施。**
>
> 它建立在「把 React key 从 slotIndex 换成 uid 就能让 webview 不重建」这个假设上。
> 该假设已被实测否决（Electron 45 + 真实 React 19）：重排 children 时无论用哪个 key，
> webview 的 guest 都会被销毁重建，webContentsId 会变。
>
> 现行方案见：
> - 决策与实测：docs/adr/0002-pane-swap-must-be-css-positioning.md
> - 设计：docs/superpowers/specs/2026-12-10-pane-swap-css-design.md
> - 计划：docs/superpowers/plans/2026-12-10-pane-swap-css.md
>
> 保留本文是因为它记录的 uid 迁移（Task 1）仍然有效，且被现行方案复用。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** 拖拽互换两个分屏后，任何模式的分屏都不重建 webview，正在播放的视频不中断。

**Architecture:** 给 PaneSlot 增加稳定的 uid，把 React 的组件 key 从槽位位置换成内容身份。互换时 handleSwapPanes 已交换完整 pane 对象，uid 随内容移动；React 因此移动 DOM 节点而不是卸载重建 webview。

**Tech Stack:** TypeScript、React 19、Electron 45、node:test（CJS）

**Spec:** docs/superpowers/specs/2026-12-09-pane-identity-design.md

## Global Constraints

- PaneSlot.uid 类型为 string，必填，用 crypto.randomUUID() 生成；不需要 isSecureContext 兜底（主进程是 Node 24，渲染层是 file:// trusted origin）
- 迁移必须幂等：同一输入重复执行，输出一致
- 测试文件为 CJS（.test.cjs），放在 tests/
- 渲染行为不能在 Mac 上验证，需人工在 Windows 确认

## Review Focus

1. **老存档首次加载**：升级后第一次打开，收藏、分组、布局、音量原样保留，只有 uid 被补上。
2. **手工编辑过的存档**：重复 uid 或缺失 uid 时仍能启动，两个分屏内容不串。
3. **三种分屏分支的互换**：直连 pane、网页模式 live pane（LivePane.tsx:3150 分支）、免费网页 pane（LivePane.tsx:3057 分支），任意组合互换都不能重建。
4. **同一槽位换新地址**：webview 应当重建并加载新页面（期望行为）。
5. **缩布局后互换**：从 2x2 切到 1x2 再互换，可见分屏内容不串位。

---

### Task 1: uid 类型、迁移纯函数、主进程与渲染层接入（必须一次提交）

> **本任务必须一次提交。** src/shared/types.ts 同时被两个 tsconfig 检查：tsconfig.electron.json 的 include 是 ["src/main","src/shared"]，tsconfig.json 的 include 是 ["src/renderer","src/shared"]。给 PaneSlot 加必填 uid 后，main.ts 的 createDefaultPanes() 与 App.tsx 的 FALLBACK_SETTINGS 会同时报 TS2322。只改一边，另一边立即红；拆成两个提交必然出现红提交。

**Files:**
- Modify: src/shared/types.ts:71-86
- Create: src/shared/pane-identity.ts
- Modify: src/main/main.ts:187-199 与 :240-246
- Modify: src/renderer/App.tsx:89-99
- Test: tests/pane-identity.test.cjs

**Interfaces:**
- Consumes: 无
- Produces:
  - PaneSlot.uid: string
  - ensurePaneUids<T>(panes: T[]): Array<T & { uid: string }>
  - mergeLoadedPanes<T extends { slotIndex?: number; uid?: string }>(saved: T[], defaults: Array<{ slotIndex: number }>): Array<T & { slotIndex: number; uid: string }>

> 签名必须是 <T>(panes: T[])，不能用 <T extends { uid?: string }>(panes: T[]): T[]。后者因 weak type 检测会拒收本来就没有 uid 的对象，且返回类型中 uid 仍是可选，实测报 TS2345 与 TS2322。

- [ ] **Step 1: 写失败的测试**

写入 tests/pane-identity.test.cjs：

```js
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ensurePaneUids, mergeLoadedPanes } = require('../dist-electron/shared/pane-identity.js');

test('fills missing uid on every pane', () => {
  const out = ensurePaneUids([{ slotIndex: 0 }, { slotIndex: 1 }]);
  assert.equal(out.length, 2);
  assert.ok(out.every((x) => typeof x.uid === 'string' && x.uid.length > 0));
  assert.notEqual(out[0].uid, out[1].uid);
});

test('preserves existing unique uids', () => {
  const out = ensurePaneUids([{ uid: 'a' }, { uid: 'b' }]);
  assert.deepEqual(out.map((x) => x.uid), ['a', 'b']);
});

test('regenerates duplicate uids, first occurrence keeps it', () => {
  const out = ensurePaneUids([{ uid: 'dup' }, { uid: 'dup' }]);
  assert.equal(out[0].uid, 'dup');
  assert.notEqual(out[1].uid, 'dup');
});

test('is idempotent', () => {
  const once = ensurePaneUids([{ slotIndex: 0 }, { slotIndex: 1 }]);
  const twice = ensurePaneUids(once);
  assert.deepEqual(twice.map((x) => x.uid), once.map((x) => x.uid));
});

test('empty array returns empty array', () => {
  assert.deepEqual(ensurePaneUids([]), []);
});

test('legacy save: keeps user data, fills uid, forces slotIndex to index', () => {
  const defaults = [{ slotIndex: 0, muted: true }, { slotIndex: 1, muted: true }];
  const saved = [{ url: 'https://live.douyin.com/2', title: 'douyin', muted: false }];
  const out = mergeLoadedPanes(saved, defaults);
  assert.equal(out.length, 1);
  assert.equal(out[0].url, 'https://live.douyin.com/2');
  assert.equal(out[0].title, 'douyin');
  assert.equal(out[0].muted, false);
  assert.equal(out[0].slotIndex, 0);
  assert.ok(out[0].uid && out[0].uid.length > 0);
});

test('mergeLoadedPanes keeps existing uid and dedupes across panes', () => {
  const defaults = [{ slotIndex: 0 }, { slotIndex: 1 }];
  const saved = [{ uid: 'same', slotIndex: 9 }, { uid: 'same', slotIndex: 9 }];
  const out = mergeLoadedPanes(saved, defaults);
  assert.equal(out[0].slotIndex, 0);
  assert.equal(out[1].slotIndex, 1);
  assert.equal(out[0].uid, 'same');
  assert.notEqual(out[1].uid, out[0].uid);
});

// 边界：uid 是空串 / 空白 / 非字符串时，必须重新生成而不是保留
test('treats empty, blank and non-string uid as missing', () => {
  assert.notEqual(ensurePaneUids([{ uid: '' }])[0].uid, '');
  assert.notEqual(ensurePaneUids([{ uid: '   ' }])[0].uid.trim(), '');
  assert.equal(typeof ensurePaneUids([{ uid: 123 }])[0].uid, 'string');
});

// 边界：不要修改入参，调用方可能在原数组上另有引用
test('does not mutate the input array', () => {
  const input = [{ slotIndex: 0 }];
  ensurePaneUids(input);
  assert.equal(input[0].uid, undefined);
});

// 边界：存档里的 slotIndex 与位置不符时，以位置为准
test('mergeLoadedPanes overrides a wrong saved slotIndex', () => {
  const out = mergeLoadedPanes([{ slotIndex: 7 }, { slotIndex: 7 }], [{ slotIndex: 0 }, { slotIndex: 1 }]);
  assert.deepEqual(out.map((x) => x.slotIndex), [0, 1]);
});

// 边界：合并默认值时不能丢掉用户的音量与偏好字段
test('mergeLoadedPanes keeps user preference fields', () => {
  const out = mergeLoadedPanes(
    [{ volume: 0.3, webZoom: 'auto', danmakuEnabled: false }],
    [{ slotIndex: 0, muted: true }]
  )[0];
  assert.equal(out.volume, 0.3);
  assert.equal(out.webZoom, 'auto');
  assert.equal(out.danmakuEnabled, false);
  assert.equal(out.muted, true);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: cd ~/code/git/yourown-live && ./node_modules/.bin/tsc -p tsconfig.electron.json && node --test tests/pane-identity.test.cjs
Expected: FAIL —— 找不到 dist-electron/shared/pane-identity.js

- [ ] **Step 3: 加类型与实现两个纯函数**

在 src/shared/types.ts 的 PaneSlot 里、slotIndex 之后插入字段 uid: string;（带注释说明它是稳定身份、不要用 slotIndex 代替）。

新建 src/shared/pane-identity.ts，导出：

- ensurePaneUids<T>(panes: T[]): Array<T & { uid: string }>：按顺序遍历，用 Set 记录已占用 uid；uid 缺失、非字符串、空串、重复时用 crypto.randomUUID() 生成并继续去重；返回新数组，不修改入参。
- mergeLoadedPanes(saved, defaults)：逐条合并 { ...defaults[i], ...saved[i], slotIndex: i }，再整体过 ensurePaneUids。

- [ ] **Step 4: 改 main.ts 两处与 App.tsx 一处**

createDefaultPanes() 的 return 包一层 ensurePaneUids，数组字面量保持原样。

main.ts:240-246 的 panes 计算改为：长度为 4 时调用 mergeLoadedPanes(parsed.settings.panes, defaults.panes)，否则用 defaults.panes。

App.tsx:89-99 的 FALLBACK_SETTINGS.panes 同样用 ensurePaneUids 包裹，字段不变。

- [ ] **Step 5: 运行测试确认通过（两个 tsconfig 都要跑）**

Run: cd ~/code/git/yourown-live && ./node_modules/.bin/tsc -p tsconfig.electron.json && ./node_modules/.bin/tsc --noEmit && node --test tests/pane-identity.test.cjs
Expected: PASS，11 个测试全过，两条 tsc 均 EXIT=0。只跑 tsconfig.electron.json 会漏掉渲染层的红。

- [ ] **Step 6: 提交**

```bash
git add src/shared/types.ts src/shared/pane-identity.ts src/main/main.ts src/renderer/App.tsx tests/pane-identity.test.cjs
git commit -m "feat(pane): add stable uid and idempotent save migration"
```

---

### Task 2: 三处 React key 全部改用 uid（核心修复）

**Files:**
- Modify: src/renderer/components/SplitGrid.tsx:293
- Modify: src/renderer/components/LivePane.tsx:3058（免费网页分支）
- Modify: src/renderer/components/LivePane.tsx:3151（网页模式 live 分支）

**Interfaces:**
- Consumes: PaneSlot.uid (Task 1)
- Produces: 无

> **必须改三处，不是两处。** LivePane 有两条 webview 渲染分支：isWebPane 免费网页走 3057 行，pane.url 且带 preload 的网页模式直播走 3150 行。只改 3058 的话，切到网页模式观看的直播分屏互换时照样重建、断播。

- [ ] **Step 1: 改三处 key**

- SplitGrid.tsx:293：key={pane.slotIndex} → key={pane.uid}
- LivePane.tsx:3058：模板 key 里 web-${pane.slotIndex} → web-${pane.uid}，保留 ${pane.url} 与 ${webUaMode}
- LivePane.tsx:3151：模板 key 里 ${pane.slotIndex}-${pane.url} → ${pane.uid}-${pane.url}

保留 url 是刻意的：同一分屏换新地址时 webview 仍需重建。

- [ ] **Step 2: 确认没有遗漏任何 slotIndex 形式的 key**

Run: cd ~/code/git/yourown-live && grep -rn "slotIndex" src/renderer/ | grep -i "key="
Expected: 无输出。必须用这条组合命令；只 grep key={pane.slotIndex} 会漏掉两个模板字符串 key。

- [ ] **Step 3: 类型检查**

Run: cd ~/code/git/yourown-live && ./node_modules/.bin/tsc --noEmit
Expected: EXIT=0

- [ ] **Step 4: 提交**

```bash
git add src/renderer/components/SplitGrid.tsx src/renderer/components/LivePane.tsx
git commit -m "fix(pane): key all three pane renderers by uid so swapping preserves webviews"
```

提交信息需说明：原先 key 含 slotIndex 且 webview key 内嵌 pane.url，互换时 webview 被卸载重建；改用 uid 后 React 移动节点而非重建。若仍断播，按序排查：uid 缺失或重复、仍有 slotIndex 形式的 key、webview 是否在别处挂载。

---

## 人工验证清单（Windows）

Task 1-2 完成后在 Windows 逐条确认。这些无法在 Mac 上自动化。

- [ ] 首次启动：收藏、分组、布局、音量原样保留
- [ ] 直连模式两个分屏互换：两端视频都不中断
- [ ] 免费网页 pane 与直播 pane 互换：两边都不重建
- [ ] 网页模式（切到网页观看）的直播分屏互换：不重建、不断播
- [ ] 互换前后记录两边 webview 的 webContentsId：应保持不变（证明是移动而非重建）
- [ ] 某个分屏换成新直播间：页面正常重新加载
- [ ] 互换后弹幕跟随各自画面，没有串台
- [ ] 拖拽后关闭应用重开：两个分屏仍在互换后的位置
- [ ] 从 2x2 切到 1x2 再互换：可见分屏内容不串位

---

## 未验证的核心假设

「webview 的 React key 从 slotIndex 换成 uid 后，React 移动 DOM 节点而不是销毁重建 guest」这一点未能实测：本机 node_modules/electron/dist 不存在（postinstall 未拉二进制）。修复依赖 React 的 key 复用语义，理论上成立，但需用上面的 webContentsId 一条在真实 Electron 中确认。

---

## 不在本计划范围

- Task 5「放大/全屏跟随」：核查后确认 App.tsx:1307-1316 已把 fromSlot 与 toSlot 对调，在旧模型下恰好等于跟随内容，加 uid 后语义不变，无需改动。
- Task 6「更新 security-review.md」：该文档第 10 行与 §9 已记录 P0/P1 已修复，本计划不重复。
