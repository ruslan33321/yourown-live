# 分屏身份化（Pane Identity）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** 拖拽互换两个分屏后，两边的 webview 不再重建，正在播放的视频不中断。

**Architecture:** 给 `PaneSlot` 增加稳定的 `uid` 字段，把 React 的组件 key 从「槽位位置」`slotIndex` 换成「内容身份」`uid`。互换时 `handleSwapPanes` 已经交换完整的 pane 对象，uid 因此自然跟随内容移动；React 看到 key 在换位置而非内容变化，会移动 DOM 节点而不是卸载重建 webview。

**Tech Stack:** TypeScript、React 19、Electron 45、node:test（CJS 测试文件）

**Spec:** `docs/superpowers/specs/2026-12-09-pane-identity-design.md`

## Global Constraints

- `PaneSlot.uid` 类型为 `string`，必填，用 `crypto.randomUUID()` 生成
- 不修改 `PersistedState` 的整体结构，只在 `settings.panes[]` 的每个元素上增加 `uid`
- 加载存档时 `parsed.settings.panes.length === 4` 的判断保持不变
- 迁移必须幂等：对同一份输入重复执行，输出完全一致
- 测试文件使用 CJS（`.test.cjs`），放在 `tests/`，运行命令为 `node --test tests/<file>.test.cjs`
- 不能在 Mac 上验证渲染行为；渲染相关行为由人工在 Windows 上验证

## Review Focus

1. **老存档首次加载**：用户升级后第一次打开应用，收藏、分组、布局、音量必须原样保留，只有 `uid` 被补上。
2. **手工编辑过的存档**：存档里出现重复 uid 或缺失 uid 时，应用仍能正常启动且两个分屏内容不串。
3. **拖拽互换后播放不中断**：左右两侧都在播放时互换，两端视频都应继续播放、进度连续。
4. **同一槽位换新地址**：把某个分屏的 URL 换成另一个直播间时，webview 应当重建并加载新页面。
5. **布局缩放后互换**：从 `2x2` 切到 `1x2` 再互换，可见分屏的内容不串位。

---

### Task 1: PaneSlot 增加 uid 字段与迁移纯函数

**Files:**
- Modify: `src/shared/types.ts:71-86`
- Create: `src/shared/pane-identity.ts`
- Test: `tests/pane-identity.test.cjs`

**Interfaces:**
- Consumes: 无
- Produces:
  - `PaneSlot.uid: string`
  - `ensurePaneUids<T extends { uid?: string }>(panes: T[]): T[]` — 返回新数组；缺失 uid 的补生成，重复的重新生成；已有且唯一的 uid 原样保留

- [ ] **Step 1: 写失败的测试**

```js
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ensurePaneUids } = require('../dist-electron/shared/pane-identity.js');

test('fills missing uid on every pane', () => {
  const panes = [{ slotIndex: 0 }, { slotIndex: 1 }];
  const out = ensurePaneUids(panes);
  assert.equal(out.length, 2);
  assert.ok(out[0].uid && typeof out[0].uid === 'string');
  assert.ok(out[1].uid && typeof out[1].uid === 'string');
  assert.notEqual(out[0].uid, out[1].uid);
});

test('preserves existing unique uids', () => {
  const panes = [{ slotIndex: 0, uid: 'a' }, { slotIndex: 1, uid: 'b' }];
  const out = ensurePaneUids(panes);
  assert.equal(out[0].uid, 'a');
  assert.equal(out[1].uid, 'b');
});

test('regenerates duplicate uids so only the first occurrence keeps it', () => {
  const panes = [{ slotIndex: 0, uid: 'dup' }, { slotIndex: 1, uid: 'dup' }];
  const out = ensurePaneUids(panes);
  assert.equal(out[0].uid, 'dup');
  assert.notEqual(out[1].uid, 'dup');
  assert.ok(out[1].uid);
});

test('is idempotent: running twice yields the same uids', () => {
  const once = ensurePaneUids([{ slotIndex: 0 }, { slotIndex: 1 }]);
  const twice = ensurePaneUids(once);
  assert.deepEqual(twice.map((p) => p.uid), once.map((p) => p.uid));
});

test('empty array returns empty array', () => {
  assert.deepEqual(ensurePaneUids([]), []);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd ~/code/git/yourown-live && ./node_modules/.bin/tsc -p tsconfig.electron.json && node --test tests/pane-identity.test.cjs`
Expected: FAIL — Cannot find module '../dist-electron/shared/pane-identity.js'

- [ ] **Step 3: 实现类型与函数**

在 `src/shared/types.ts` 的 `PaneSlot` 里，把 `slotIndex: number;` 之后插入一行：

```ts
  /** 分屏的稳定身份。互换位置时随内容一起移动；不要用 slotIndex 代替它。 */
  uid: string;
```

新建 `src/shared/pane-identity.ts`，导出 `ensurePaneUids`。实现要点：按数组顺序遍历，维护一个 `Set<string>` 记录已占用 uid；uid 缺失、非字符串、为空串、或已在 Set 中时，用 `crypto.randomUUID()` 生成新的并继续去重直到不冲突；其余原样保留。返回新数组，不修改入参。

- [ ] **Step 4: 运行测试确认通过**

Run: `cd ~/code/git/yourown-live && ./node_modules/.bin/tsc -p tsconfig.electron.json && node --test tests/pane-identity.test.cjs`
Expected: PASS，5 个测试全过

- [ ] **Step 5: 提交**

```bash
git add src/shared/types.ts src/shared/pane-identity.ts tests/pane-identity.test.cjs
git commit -m "feat(pane): add stable uid to PaneSlot with idempotent migration helper"
```

---
---

### Task 2: 主进程默认 pane 与存档加载接入 uid

**Files:**
- Modify: `src/main/main.ts:188-199`（createDefaultPanes）
- Modify: `src/main/main.ts:240-246`（存档加载）
- Test: `tests/pane-identity.test.cjs`（追加一个针对老存档的用例）

**Interfaces:**
- Consumes: `ensurePaneUids` (Task 1)
- Produces: `createDefaultPanes(): PaneSlot[]` 返回的每个 pane 都带唯一 uid

- [ ] **Step 1: 写失败的测试**

追加到 `tests/pane-identity.test.cjs`：

```js
test('legacy save without uid gets uids and keeps user data', () => {
  const legacy = [
    { slotIndex: 0, url: 'https://live.bilibili.com/1', title: 'B站', muted: false, volume: 0.5 },
    { slotIndex: 1, url: 'https://live.douyin.com/2', title: '抖音', muted: true },
  ];
  const out = ensurePaneUids(legacy);
  assert.equal(out[0].url, 'https://live.bilibili.com/1');
  assert.equal(out[0].volume, 0.5);
  assert.equal(out[1].title, '抖音');
  assert.ok(out.every((p) => typeof p.uid === 'string' && p.uid.length > 0));
});
```

- [ ] **Step 2: 运行测试确认通过**

Run: `cd ~/code/git/yourown-live && ./node_modules/.bin/tsc -p tsconfig.electron.json && node --test tests/pane-identity.test.cjs`
Expected: PASS。此用例锁住「老存档内容不被破坏」这个行为（迁移函数在 Task 1 已实现）。

- [ ] **Step 3: 改 createDefaultPanes**

在 `createDefaultPanes` 的 return 表达式外面包一层 `ensurePaneUids`，数组字面量内容保持不变，只额外保证每个元素带 uid。

- [ ] **Step 4: 改存档加载路径**

把 `main.ts:240-246` 的 panes 计算改为对合并结果再跑一次迁移：先用默认值补齐每个 pane 字段，再整体传给 `ensurePaneUids`。顺序很重要：先合并再迁移，老存档缺失的字段由默认值补齐后 uid 才会被正确识别。

- [ ] **Step 5: 类型检查**

Run: `cd ~/code/git/yourown-live && ./node_modules/.bin/tsc -p tsconfig.electron.json --noEmit`
Expected: EXIT=0

- [ ] **Step 6: 提交**

```bash
git add src/main/main.ts tests/pane-identity.test.cjs
git commit -m "feat(pane): generate uid in default panes and migrate legacy saves"
```

---

### Task 3: 渲染层初始 pane 生成 uid

**Files:**
- Modify: `src/renderer/App.tsx:89-99`

**Interfaces:**
- Consumes: `ensurePaneUids` (Task 1)
- Produces: 渲染层初始 settings.panes 的每个元素都带唯一 uid

- [ ] **Step 1: 改初始 pane 构造**

把 `App.tsx:89` 的 `panes: [0, 1, 2, 3].map(...)` 改为用 `ensurePaneUids` 包裹同样的数组字面量。字段与现有完全一致，不要增删。

- [ ] **Step 2: 类型检查**

Run: `cd ~/code/git/yourown-live && ./node_modules/.bin/tsc --noEmit`
Expected: EXIT=0。PaneSlot.uid 必填会强制所有构造点补齐，任何遗漏在此暴露。

- [ ] **Step 3: 提交**

```bash
git add src/renderer/App.tsx
git commit -m "feat(pane): generate uid for renderer initial panes"
```

---

### Task 4: React key 改用 uid（核心修复）

**Files:**
- Modify: `src/renderer/components/SplitGrid.tsx:293`
- Modify: `src/renderer/components/LivePane.tsx:3058`

**Interfaces:**
- Consumes: `PaneSlot.uid` (Task 1)
- Produces: 无

- [ ] **Step 1: 改 LivePane 的 key**

`SplitGrid.tsx:293` 由 `key={pane.slotIndex}` 改为 `key={pane.uid}`。

- [ ] **Step 2: 改 webview 的 key**

`LivePane.tsx:3058` 的模板字符串由 `web-${pane.slotIndex}-...` 改为 `web-${pane.uid}-...`，保留后面的 `${pane.url}-${webUaMode}`。保留 url 是刻意的：同一分屏换新地址时 webview 仍需重建。

- [ ] **Step 3: 确认没有其他位置用 slotIndex 当 React key**

Run: `cd ~/code/git/yourown-live && grep -rn "key={pane.slotIndex}" src/renderer/`
Expected: 无输出

- [ ] **Step 4: 类型检查**

Run: `cd ~/code/git/yourown-live && ./node_modules/.bin/tsc --noEmit`
Expected: EXIT=0

- [ ] **Step 5: 提交**

```bash
git add src/renderer/components/SplitGrid.tsx src/renderer/components/LivePane.tsx
git commit -m "fix(pane): key panes by uid so swapping preserves live webviews"
```

提交信息正文需说明：互换前 key 是 slotIndex，webview key 内嵌 pane.url，导致互换时 webview 被卸载重建。改用 uid 后 React 移动 DOM 节点而非重建。并列出如果仍然断播的排查顺序：uid 缺失或重复、其他仍按 slotIndex 的 key、LivePane 内其他挂载点。

---

### Task 5: 放大与全屏状态随内容移动

**Files:**
- Modify: `src/renderer/App.tsx:1307-1316`

**Interfaces:**
- Consumes: 无
- Produces: 无

- [ ] **Step 1: 确认现有行为**

读 `App.tsx:1307-1316`。`setMaximizedSlotIndex` 与 `setFullscreenSlotIndex` 已把 fromSlot 与 toSlot 互换，在旧模型下恰好等于「放大跟着内容走」。加 uid 后语义不变，因此本任务不改逻辑，只补注释锁定意图。

- [ ] **Step 2: 补注释**

在 `App.tsx:1307` 的 `setMaximizedSlotIndex` 上方加一行注释：放大与全屏跟着分屏内容走，互换时两槽位状态对调，与 pane 本体一起移动。不要改动这两处 setter 的逻辑。

- [ ] **Step 3: 类型检查**

Run: `cd ~/code/git/yourown-live && ./node_modules/.bin/tsc --noEmit`
Expected: EXIT=0

- [ ] **Step 4: 提交**

```bash
git add src/renderer/App.tsx
git commit -m "docs(pane): note that maximize/fullscreen follow pane content on swap"
```

---

### Task 6: 更新过时的安全审查文档

**Files:**
- Modify: `docs/security-review.md:9-15`（结论摘要表）

- [ ] **Step 1: 标注已修复项**

该文档写于 v0.1.14。把 P0（斗鱼 node:vm）与 P1（media 权限）标注为已修复，分别指向 `src/main/douyu-signer.ts` 与 `isAllowedSessionPermission()`；补充更新链 SHA 强制校验的现状。保留原有分析，只追加状态标注。

- [ ] **Step 2: 提交**

```bash
git add docs/security-review.md
git commit -m "docs(security): mark fixed items in review against current code"
```

---

## 人工验证清单（Windows）

完成 Task 1-4 后，在 Windows 上逐条确认。这些行为无法在本机自动化验证。

- [ ] 首次启动：收藏、分组、布局、音量原样保留
- [ ] 左右两侧都播放时互换：两端视频都不中断
- [ ] 互换后弹幕跟随各自画面，没有串台
- [ ] 某个分屏换成新直播间：页面正常重新加载
- [ ] 拖拽后关闭应用重开：两个分屏仍在互换后的位置
- [ ] 从 2x2 切到 1x2 再互换：可见分屏内容不串位
